import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

const root = resolve(import.meta.dirname, '..', '..');
const [chrome, perfetto, output = 'artifacts/R6-live'] = process.argv.slice(2);
assert(chrome && perfetto, 'Usage: node research/R6/live-pilot.mjs <trusted-chrome> <trusted-perfetto> [private-output-root]');
const outputRoot = resolve(output);
await mkdir(outputRoot, { recursive: true });
const out = await mkdtemp(join(outputRoot, 'run-'));
const store = join(out, 'store');
const order = ['baseline', 'standard', 'extended', 'cdp-full', 'cpu'];
const html = '<!doctype html><meta charset=utf-8><title>Owned capture pilot</title><link rel=icon href="data:,">' +
  '<button id=run>Run</button><output id=result></output><script>' +
  'function r6OwnedCompute() { const end = performance.now() + 180; let n = 0;' +
  ' while (performance.now() < end) { n += 1; } return n; }' +
  'function r6NeverCalled() { throw new Error("negative control"); }' +
  'document.querySelector("#run").onclick = async () => {' +
  ' const response = await fetch("/controlled"); const n = r6OwnedCompute();' +
  ' if (response.status !== 202 || n === 0) throw new Error("oracle failure");' +
  ' document.querySelector("#result").textContent = "Verified fixture complete"; };' +
  '</script>';
const digest = value => createHash('sha256').update(value).digest('hex');
const fingerprintPaths = ['research/R6/live-pilot.mjs', 'research/R6/live-protocol.md', 'packages/server/src/browser.mjs',
  'packages/server/src/analysis/planner.mjs', 'packages/server/src/trace-capture.mjs', 'packages/server/dist/cli.mjs'];
const checks = { positive: 0, negative: 0 };
const site = createServer(async (request, response) => {
  if (request.url === '/') response.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store' }).end(html);
  else if (request.url === '/controlled') {
    checks.positive += 1;
    await delay(110);
    response.writeHead(202, { 'cache-control': 'no-store' }).end('controlled');
  } else if (request.url === '/control-not-issued') {
    checks.negative += 1;
    response.writeHead(418).end();
  } else response.writeHead(404).end();
});
const client = new Client({ name: 'agentic-debugger-r6-pilot', version: '1.0.0' });
const transport = new StdioClientTransport({ command: process.execPath, cwd: root, stderr: 'ignore',
  args: [join(root, 'packages/server/dist/cli.mjs'), '--offline', '--store-dir', store,
    '--chrome-path', resolve(chrome), '--perfetto-path', resolve(perfetto)] });
const result = {
  schemaVersion: 1, revision: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim(),
  environment: { node: process.version, os: process.platform, arch: process.arch, headless: true },
  sourceSha256: Object.fromEntries(await Promise.all(fingerprintPaths.map(async path => [path, digest(await readFile(join(root, path)))]))),
  perfettoSha256: digest(await readFile(perfetto)), fixtureSha256: digest(html), order, attempts: [],
};
const save = () => writeFile(join(out, 'result.json'), JSON.stringify(result, null, 2) + '\n');

async function call(name, args) {
  const response = await client.callTool({ name, arguments: args }, { timeout: 2400 });
  if (response.isError || !response.structuredContent) {
    throw Object.assign(new Error(name + ' failed'), { code: response.structuredContent?.error?.code ?? 'MCP_CONTRACT' });
  }
  return response.structuredContent;
}

async function job(tool, args, budget = 7800) {
  const start = performance.now();
  const { jobId } = await call(tool, args);
  do {
    const row = await call('debug_status', { jobId });
    if (row.terminal) return { state: row.state, error: row.error?.code, runId: row.result?.runIds?.[0],
      sessionId: row.result?.sessionId, wallMs: performance.now() - start };
    await delay(50);
  } while (performance.now() - start < budget);
  await call('debug_cancel', { jobId });
  return { state: 'cancel-requested', wallMs: performance.now() - start };
}

async function inspect(runId) {
  const run = join(store, 'runs', runId);
  const manifest = JSON.parse(await readFile(join(run, 'manifest.json'), 'utf8'));
  const artifacts = manifest.artifacts.map(({ kind, bytes }) => ({ kind, bytes }));
  const provenance = { browser: manifest.environment.browserVersion, perfetto: manifest.environment.perfettoVersion,
    backend: manifest.environment.backendVersion };
  const observed = { capture: manifest.captureMode, status: manifest.status, assertions: manifest.assertions, artifacts,
    storedArtifactBytes: artifacts.reduce((sum, item) => sum + item.bytes, 0), provenance,
    trace: manifest.traceCapture?.status, import: manifest.traceImport?.status, runWallMs: manifest.durationMs };
  if (artifacts.some(artifact => artifact.kind === 'evidence')) {
    const saved = JSON.parse(await readFile(join(run, 'normalized.json'), 'utf8'));
    observed.coverage = saved.coverage.map(({ sourceId, status, scope, observedCount, droppedCount, reasons }) =>
      ({ sourceId, status, scopeFields: Object.keys(scope).sort(), observedCount, droppedCount, reasons }));
  }
  const network = await call('debug_query', { runId, queryId: 'network.slowest', limit: 10 });
  const networkControls = network.rows.filter(row => [202, 418].includes(row.data?.statusCode));
  observed.networkQuery = { coverage: network.coverageStatus, controls: networkControls.map(row =>
    ({ statusCode: row.data.statusCode, duration: row.metrics.duration, sourceId: row.sourceId })) };
  const cpu = await call('debug_query', { runId, queryId: 'cpu.topFunctions', limit: 40 });
  const cpuControls = cpu.rows.filter(row => ['r6OwnedCompute', 'r6NeverCalled'].includes(row.label));
  observed.cpuQuery = { coverage: cpu.coverageStatus, rows: cpu.rows.length, controls: cpuControls.map(row =>
    ({ label: row.label, sourceId: row.sourceId, metrics: row.metrics })) };
  return observed;
}

async function planner(sessionId, runId) {
  const output = {};
  for (const focus of ['network', 'cpu']) {
    const plan = await call('debug_plan', { focus, runId, sessionId, allowIntrusive: true,
      budget: { maxPasses: 1, captureMs: 1800, totalCaptureMs: 1800 } });
    output[focus] = { status: plan.status, hypothesis: plan.hypothesis, offline: plan.offline,
      passes: plan.passes.map(pass => ({ profile: pass.profile.id, status: pass.status })), missing: plan.missing };
  }
  return output;
}

let sessionId;
let deadline;
const hardDeadline = () => {
  result.status = 'timed-out';
  client.close().catch(() => {});
  site.closeAllConnections();
};
await save();
try {
  await new Promise((ready, fail) => { site.once('error', fail); site.listen(0, '127.0.0.1', ready); });
  const start = performance.now();
  deadline = setTimeout(hardDeadline, 57000);
  const origin = 'http://127.0.0.1:' + site.address().port;
  const scenario = {
    schemaVersion: 1, name: 'R6 R9 shared network and CPU fixture', startUrl: origin + '/', viewport: { width: 900, height: 700 },
    measurement: { warmupRuns: 0, maxCaptureMs: 1800, settleMs: 150 },
    steps: [
      { id: 'perform', action: 'click', locator: { css: '#run' } },
      { id: 'ready', action: 'waitFor', condition: { kind: 'textVisible', text: 'Verified fixture complete' }, timeoutMs: 1000 },
    ],
    assertions: [{ id: 'done', kind: 'textVisible', text: 'Verified fixture complete' }, { id: 'clean', kind: 'noPageErrors' }],
  };
  result.scenario = { ...scenario, startUrl: '<owned-loopback>/' };
  await client.connect(transport, { timeout: 5500 });
  const connect = await job('debug_connect', { url: origin, revision: result.revision });
  sessionId = connect.sessionId;
  assert(sessionId, 'Own-browser connection was not established');
  for (const mode of order) {
    const row = { mode, startedMs: performance.now() - start };
    result.attempts.push(row);
    if (row.startedMs > 47000 || result.status === 'timed-out') {
      row.status = 'not-run-budget';
      continue;
    }
    const before = { ...checks };
    try {
      row.job = await job('debug_record', { sessionId, capture: mode, scenario, requestId: 'r6-live-' + mode });
      if (row.job.runId) row.capture = await inspect(row.job.runId);
    } catch (error) { row.error = { name: error.name, code: error.code ?? null }; }
    finally {
      row.oracle = { positive: checks.positive - before.positive, negative: checks.negative - before.negative };
      await save();
    }
  }
  const baseline = result.attempts[0]?.job?.runId;
  if (baseline && performance.now() - start < 50000) result.planFromBaseline = await planner(sessionId, baseline);
  if (!result.status) result.status = 'measured';
} catch (error) {
  result.status ??= 'failed';
  result.error = { name: error.name, code: error.code ?? null, message: error.message };
  process.exitCode = 1;
} finally {
  if (sessionId && result.status !== 'timed-out') result.close = await job('debug_close', { sessionId }, 2500).catch(() => ({ state: 'close-failed' }));
  await client.close().catch(() => {});
  site.closeAllConnections();
  await new Promise(ready => site.close(ready));
  clearTimeout(deadline);
  await save();
  console.log(join(out, 'result.json'));
}
