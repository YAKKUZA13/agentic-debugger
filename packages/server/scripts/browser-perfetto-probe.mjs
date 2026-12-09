import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { resolve, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import puppeteer from 'puppeteer-core';
import { serveDemo } from '../../../scripts/serve.mjs';
import { connectBrowser } from '../src/browser.mjs';
import { analyzeTrace } from '../src/perfetto.mjs';
import { normalizeEvidence } from '../src/evidence/index.mjs';
import { analyze } from '../src/analysis/index.mjs';
import { scenarioSchema } from '../src/scenario.mjs';

const [chromePath, perfettoPath, output = 'artifacts/mcp-a0/probe', variant = 'catalog'] = process.argv.slice(2);
const variants = ['catalog', 'queued', 'webmcp', 'webmcp-unavailable', 'extended', 'lifecycle', 'layout-forced', 'layout-control'];
assert(chromePath && perfettoPath && variants.includes(variant),
  `Usage: node browser-perfetto-probe.mjs <chrome> <perfetto|-> [output] [${variants.join('|')}]`);
await mkdir(output, { recursive: true });
const storeDir = await mkdtemp(join(resolve(output), 'session-'));
const queued = variant === 'queued';
const layout = variant.startsWith('layout-');
const extended = variant === 'extended' || layout;
let sendInput;
let keyboardSent;

async function serveQueuedFixture() {
  const html = `<!doctype html><meta charset="utf-8"><title>Queued input fixture</title>
<button id="arm">Arm test input</button><output id="result">Ready</output>
<script>
  document.querySelector('#arm').addEventListener('click', () => {
    fetch('/armed', { method: 'POST' }).then(() => setTimeout(() => {
      performance.mark('fixture-main-task-start');
      const start = performance.now();
      while (performance.now() - start < 300) {}
      performance.mark('fixture-main-task-end');
    }, 40));
  });
  document.querySelector('#arm').addEventListener('keydown', event => {
    if (event.isTrusted && event.key === 'x') document.querySelector('#result').textContent = 'Input processed';
  });
</script>`;
  const server = createServer((request, response) => {
    if (request.url === '/') { response.writeHead(200, { 'content-type': 'text/html' }).end(html); return; }
    if (request.url === '/armed' && request.method === 'POST') {
      response.writeHead(204).end();
      keyboardSent = delay(120).then(() => sendInput());
      return;
    }
    response.writeHead(404).end();
  });
  await new Promise((ready, fail) => { server.once('error', fail); server.listen(0, '127.0.0.1', ready); });
  return { origin: `http://127.0.0.1:${server.address().port}`, close: () => new Promise(resolve => server.close(resolve)) };
}

async function serveLayoutFixture() {
  const html = `<!doctype html><meta charset="utf-8"><title>Layout fixture</title>
<button id="layout">Render grid</button><div id="grid"></div><output id="result">Ready</output>
<style>#grid { display: grid; grid-template-columns: repeat(auto-fit,minmax(35px,1fr)); } #grid div { height: 7px; }</style>
<script>
  const grid = document.querySelector('#grid');
  for (let i = 0; i < 700; i++) grid.append(document.createElement('div'));
  document.querySelector('#layout').addEventListener('click', () => {
    let layoutHeight;
    ${variant === 'layout-forced' ? `
      for (let i = 0; i < 550; i++) {
        grid.style.width = (690 + i % 13) + 'px';
        layoutHeight = grid.offsetHeight;
      }` : `
      for (let i = 0; i < 550; i++) grid.style.width = (690 + i % 13) + 'px';
      layoutHeight = grid.offsetHeight;`}
    document.querySelector('#result').textContent = layoutHeight > 0 ? 'Rendered' : 'Missing';
  });
</script>`;
  const server = createServer((_request, response) => response.writeHead(200, { 'content-type': 'text/html' }).end(html));
  await new Promise((ready, fail) => { server.once('error', fail); server.listen(0, '127.0.0.1', ready); });
  return { origin: `http://127.0.0.1:${server.address().port}`, close: () => new Promise(resolve => server.close(resolve)) };
}

async function ownedProcessTree(roots) {
  if (roots.length !== 2) throw new Error('Could not establish owned Chrome and DevTools process IDs.');
  const run = promisify(execFile);
  const rows = process.platform === 'win32' ? (await run(join(process.env.SystemRoot ?? 'C:/Windows',
    'System32/WindowsPowerShell/v1.0/powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command',
    'Get-CimInstance Win32_Process | ForEach-Object { "{0} {1}" -f $_.ProcessId,$_.ParentProcessId }'],
  { windowsHide: true, timeout: 5000 })).stdout : (await run('ps', ['-eo', 'pid=,ppid='], { timeout: 5000 })).stdout;
  const processes = rows.trim().split(/\r?\n/).map(line => line.trim().split(/\s+/).map(Number));
  const owned = new Set(roots);
  for (let count = 0; count <= processes.length; count++) {
    const size = owned.size;
    for (const [pid, parent] of processes) if (owned.has(parent)) owned.add(pid);
    if (owned.size === size) return [...owned];
  }
  throw new Error('Failed to enumerate owned processes.');
}

async function assertClosedProcesses(pids) {
  const live = () => pids.filter(pid => {
    try { process.kill(pid, 0); return true; }
    catch (error) { return error.code !== 'ESRCH'; }
  });
  const deadline = performance.now() + 4000;
  while (performance.now() < deadline && live().length) await delay(40);
  assert.deepEqual(live(), [], 'Owned Chrome or DevTools processes remained.');
  assert(!(await readdir(storeDir)).some(name => name.startsWith('owned-chrome-')), 'Owned browser profile remained.');
}

const site = queued ? await serveQueuedFixture() : layout ? await serveLayoutFixture() : await serveDemo();
const startUrl = `${site.origin}/${variant === 'webmcp' ? '?debug=1&webmcp=1' : variant === 'extended' ? '?fixture=handler' : ''}`;
const config = { chromePath, ...(perfettoPath === '-' ? {} : { perfettoPath, offline: true }),
  storeDir, webmcp: variant.startsWith('webmcp') };
const tracePath = join(storeDir, 'trace.json.gz');
const runId = `run-probe-${variant}`;
let connection;
let observerBrowser;
try {
  connection = await connectBrowser(config, startUrl);
  const lifecycle = [];
  if (variant === 'lifecycle') {
    const waiting = scenarioSchema.parse({ schemaVersion: 1, name: variant, startUrl, steps: [
      { id: 'wait', action: 'waitFor', condition: { kind: 'textVisible', text: 'Never appears' }, timeoutMs: 2000 },
    ] });
    for (const code of ['TIMEOUT', 'CANCELLED']) {
      const controller = new AbortController();
      const timer = code === 'CANCELLED' ? setTimeout(() => controller.abort(), 450) : undefined;
      const started = performance.now();
      try {
        await assert.rejects(connection.capture(waiting, { tracePath: join(storeDir, `${code}.json.gz`), runId: `${runId}-${code}`, signal: controller.signal }),
          error => {
            assert.equal(error.code, code);
            assert.equal(error.captured?.trace, true, 'Interrupted capture should retain a usable private trace.');
            assert.equal(connection.isClosed(), false, 'Interrupting a read-only condition should preserve the connection.');
            return true;
          });
        lifecycle.push({ outcome: code, wallMs: performance.now() - started, partialTrace: true });
      } finally { clearTimeout(timer); }
    }
  }
  if (queued) {
    // Independent trusted CDP input against this test's one owned Chrome, without waiting on the renderer's DOM.
    const [profile] = (await readdir(storeDir)).filter(name => /^owned-chrome-[a-zA-Z0-9]+$/.test(name));
    assert(profile);
    const [port, endpoint] = (await readFile(join(storeDir, profile, 'DevToolsActivePort'), 'utf8')).trim().split(/\r?\n/);
    assert.match(port, /^[1-9][0-9]{0,4}$/);
    assert.match(endpoint, /^\/devtools\/browser\/[a-f0-9-]+$/);
    observerBrowser = await puppeteer.connect({ browserWSEndpoint: `ws://127.0.0.1:${port}${endpoint}` });
    const [inputPage, ...otherPages] = await observerBrowser.pages();
    assert.equal(otherPages.length, 0);
    assert.equal(inputPage.url(), startUrl);
    sendInput = () => inputPage.keyboard.press('x');
  }
  const steps = queued ? [
    { id: 'arm', action: 'click', locator: { css: '#arm' } },
    { id: 'wait', action: 'waitFor', condition: { kind: 'textVisible', text: 'Input processed' } },
  ] : layout ? [
    { id: 'layout', action: 'click', locator: { css: '#layout' } },
    { id: 'wait', action: 'waitFor', condition: { kind: 'textVisible', text: 'Rendered' } },
  ] : [
    { id: 'query', action: 'fill', locator: { css: '#items-query' }, value: 'bracket' },
    { id: 'submit', action: 'click', locator: { css: '#search button' } },
    { id: 'wait', action: 'waitFor', condition: { kind: 'elementCount', locator: { css: '#items li' }, count: 2 } },
  ];
  const assertions = queued ? [{ id: 'received', kind: 'textVisible', text: 'Input processed' }] : layout ?
    [{ id: 'rendered', kind: 'textVisible', text: 'Rendered' }] : [
    { id: 'matches', kind: 'elementCount', locator: { css: '#items li' }, count: 2 },
    { id: 'healthy', kind: 'noPageErrors' },
  ];
  const scenario = scenarioSchema.parse({ schemaVersion: 1, name: variant, startUrl, steps, assertions,
    measurement: { settleMs: 200, maxCaptureMs: 10000 } });
  const capture = await connection.capture(scenario, { tracePath, runId, mode: extended ? 'extended' : 'standard' });
  await keyboardSent;
  assert(capture.trace);
  assert(capture.steps.every(step => step.status === 'pass'), JSON.stringify(capture.steps));
  assert(capture.assertions.every(assertion => assertion.status === 'pass'), JSON.stringify(capture.assertions));
  const imports = [];
  for (let index = 0; index < 5; index++) {
    const start = performance.now();
    const imported = await analyzeTrace(config, { tracePath, runId, clocks: capture.clocks, clockMarkers: capture.clockMarkers });
    imports.push({ ...imported, adapterWallMs: performance.now() - start });
  }
  const [perfetto] = imports;
  assert(perfetto.importSummary.sliceCount > 0);
  assert(perfetto.clocks.some(clock => clock.clockId === 'perfetto-trace' && clock.status === 'verified'));
  const clocks = new Map([...capture.clocks, ...perfetto.clocks].map(clock => [clock.clockId, clock]));
  const evidence = normalizeEvidence({ runId, observations: [...capture.observations, ...perfetto.observations],
    coverage: [...capture.coverage, ...perfetto.coverage], clocks: [...clocks.values()] });
  const report = analyze({ runId, status: capture.status, durationMs: capture.durationMs }, evidence);
  let groundTruth;
  if (queued) {
    assert(report.findings.some(finding => finding.ruleId === 'responsiveness.input-delay-dominant'));
    assert(report.findings.some(finding => finding.ruleId === 'responsiveness.main-thread-overlap' && finding.assessment === 'candidate'));
    const [page] = await observerBrowser.pages();
    groundTruth = await page.evaluate(() => ({ start: performance.getEntriesByName('fixture-main-task-start')[0]?.startTime,
      end: performance.getEntriesByName('fixture-main-task-end')[0]?.startTime }));
    const task = evidence.observations.find(item => item.sourceId === 'chrome-trace' && item.metrics.duration.value >= 250);
    const key = evidence.observations.find(item => item.sourceId === 'event-timing' && item.label === 'keydown' && item.metrics.inputDelay.value > 100);
    assert(task && key);
    const { captureStartNative } = capture.clockMarkers[0];
    groundTruth = { taskStartMs: groundTruth.start - captureStartNative, taskEndMs: groundTruth.end - captureStartNative,
      importedTaskStartMs: task.startMs, importedTaskEndMs: task.endMs, trustedKeyStartMs: key.startMs };
    assert(groundTruth.taskStartMs < key.startMs && groundTruth.taskEndMs > key.startMs);
    assert(Math.abs(groundTruth.importedTaskStartMs - groundTruth.taskStartMs) < 5);
    assert(Math.abs(groundTruth.importedTaskEndMs - groundTruth.taskEndMs) < 5);
  }
  const webmcpCoverage = evidence.coverage.find(item => item.sourceId === 'webmcp-snapshot');
  if (variant === 'webmcp') {
    assert(evidence.observations.some(item => item.sourceId === 'webmcp-snapshot' && item.kind === 'app-operation'), JSON.stringify(webmcpCoverage));
    assert(webmcpCoverage.reasons.includes('The allowlisted operation response matched its snapshot record.'), JSON.stringify(webmcpCoverage));
  }
  if (variant === 'webmcp-unavailable') assert.equal(webmcpCoverage?.status, 'unavailable');
  if (variant === 'extended') assert(evidence.observations.some(item => item.sourceId === 'browser-loaf' && item.kind === 'frame'));
  if (layout) assert.equal(report.findings.some(item => item.ruleId === 'rendering.forced-layout'), variant === 'layout-forced');
  if (variant === 'lifecycle') {
    const pids = await ownedProcessTree(connection.ownedProcessIds());
    await connection.close();
    await assertClosedProcesses(pids);
    lifecycle.push({ outcome: 'recovered-then-closed', observedOwnedProcesses: pids.length, leakedOwnedProcesses: 0 });
  }
  const bytes = await readFile(tracePath);
  const result = {
    variant, node: process.version, browser: connection.metadata, perfetto: perfetto.version,
    run: { runId, status: capture.status, durationMs: capture.durationMs },
    trace: { bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') },
    steps: capture.steps, assertions: capture.assertions, coverage: evidence.coverage, clocks: evidence.clocks,
    imports: imports.map(item => ({ ...item.importSummary, adapterWallMs: item.adapterWallMs })),
    findings: report.findings, metrics: report.metrics,
    ...(groundTruth ? { groundTruth } : {}), ...(lifecycle.length ? { lifecycle } : {}),
  };
  await writeFile(join(storeDir, 'probe.json'), JSON.stringify(result, null, 2), { mode: 0o600 });
  await writeFile(join(storeDir, 'evidence.json'), JSON.stringify(evidence), { mode: 0o600 });
  console.log(JSON.stringify({ result: join(storeDir, 'probe.json'), tracePath, trace: result.trace,
    findings: report.findings.map(item => item.ruleId), adapterWallMs: result.imports.map(item => item.adapterWallMs), groundTruth, lifecycle }));
} finally {
  try { await observerBrowser?.disconnect(); } finally {
    try { await connection?.close(); } finally { await site.close(); }
  }
}
