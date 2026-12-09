import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { arch, platform, release } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { ownedEnvironment } from '../../packages/server/src/browser.mjs';

const root = resolve(import.meta.dirname, '..', '..');
const { values, positionals } = parseArgs({ allowPositionals: true, options: { pilot: { type: 'boolean' } } });
const [chromePath, perfettoPath, output = 'artifacts/AD-08'] = positionals;
assert(chromePath && perfettoPath, 'Usage: node research/AD-08/run.mjs <trusted-chrome> <trusted-perfetto> [private-output-root] [--pilot]');
const revision = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
const digest = value => createHash('sha256').update(value).digest('hex');
const fixture = await readFile(new URL('../B0/fixture.html', import.meta.url));
const sources = ['browser.mjs', 'mcp.mts', 'service.mjs', 'storage/store.mjs', 'trace-capture.mjs', 'perfetto.mjs'];
const sourceHashes = Object.fromEntries(await Promise.all(sources.map(async file =>
  [file, digest(await readFile(join(root, 'packages/server/src', file)))])));
const perfettoSha256 = digest(await readFile(perfettoPath));
const outputRoot = resolve(output);
await mkdir(outputRoot, { recursive: true });
const directory = await mkdtemp(join(outputRoot, 'run-'));
const store = join(directory, 'store');
const resultPath = join(directory, 'result.json');
const expected = values.pilot ? 1 : 10;
const result = {
  schemaVersion: 1, baselineRevision: revision, sourceHashes, fixtureSha256: digest(fixture), perfettoSha256,
  kind: values.pilot ? 'pilot' : 'formal', expected,
  environment: { node: process.version, os: platform(), arch: arch(), osRelease: release(),
    viewport: { width: 1920, height: 1080 }, deviceScaleFactor: 1, headless: true },
  arms: [{ name: 'direct', captureMode: 'cdp-full', workload: 'graphics', historyWrites: false, warmupRuns: 1 }],
  attempts: [],
};
let latestMeasurement;
const site = createServer(async (request, response) => {
  let pathname;
  try { ({ pathname } = new URL(request.url, 'http://127.0.0.1')); }
  catch { response.writeHead(400).end(); return; }
  if (pathname === '/data') {
    await delay(125);
    response.writeHead(200, { 'content-type': 'text/plain', 'cache-control': 'no-store' }).end('fixture data');
  } else if (pathname === '/metrics' && request.method === 'POST') {
    let payload = '';
    for await (const chunk of request) {
      payload += chunk;
      if (payload.length > 32_768) { response.writeHead(413).end(); return; }
    }
    try { latestMeasurement = JSON.parse(payload); } catch { response.writeHead(400).end(); return; }
    response.writeHead(204).end();
  } else if (pathname === '/') {
    response.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store' }).end(fixture);
  } else response.writeHead(404).end();
});

function save() {
  return writeFile(resultPath, `${JSON.stringify(result, null, 2)}\n`);
}

function scenario(origin) {
  return {
    schemaVersion: 1, name: 'AD-08 1920x1080 local WebGL readback',
    startUrl: `${origin}/?workload=graphics&history=no`, viewport: { width: 1920, height: 1080 },
    measurement: { warmupRuns: 1, maxCaptureMs: 20000, settleMs: 150 },
    steps: [
      { id: 'ready', action: 'waitFor', condition: { kind: 'visible', locator: { css: '#start' } }, timeoutMs: 650 },
      { id: 'start', action: 'click', locator: { css: '#start' } },
      { id: 'complete', action: 'waitFor', condition: { kind: 'textVisible', text: 'Finished' }, timeoutMs: 10000 },
    ],
    assertions: [{ id: 'finished', kind: 'textVisible', text: 'Finished' }, { id: 'error-free', kind: 'noPageErrors' }],
  };
}

const client = new Client({ name: 'agentic-debugger-ad08-fixture', version: '1.0.0' });
const transport = new StdioClientTransport({
  command: process.execPath, cwd: root, stderr: 'ignore', env: ownedEnvironment(),
  args: [join(root, 'packages/server/dist/cli.mjs'), '--offline', '--store-dir', store,
    '--chrome-path', resolve(chromePath), '--perfetto-path', resolve(perfettoPath)],
});
const rpcErrors = [];
client.onerror = error => rpcErrors.push({ name: error.name, code: error.code });

async function call(name, args) {
  const response = await client.callTool({ name, arguments: args }, { timeout: 5000 });
  if (response.isError) {
    const code = response.structuredContent?.error?.code ?? 'MCP_TOOL_FAILED';
    throw Object.assign(new Error(`${name}: ${code}`), { code });
  }
  return response.structuredContent;
}

async function job(tool, args) {
  const { jobId } = await call(tool, args);
  const started = performance.now();
  const phases = [];
  for (;;) {
    const state = await call('debug_status', { jobId });
    const elapsedMs = performance.now() - started;
    if (state.phase && phases.at(-1)?.name !== state.phase) phases.push({ name: state.phase, elapsedMs });
    if (state.terminal) return { state: state.state, result: state.result, errorCode: state.error?.code, phases, elapsedMs };
    if (elapsedMs > 125000) {
      await call('debug_cancel', { jobId });
      throw Object.assign(new Error('Fixture client poll deadline exceeded'), { code: 'CLIENT_TIMEOUT' });
    }
    await delay(100);
  }
}

function summarize() {
  const order = values => values.filter(Number.isFinite).sort((a, b) => a - b);
  const quantile = (values, percentile) => order(values)[Math.ceil(values.filter(Number.isFinite).length * percentile) - 1] ?? null;
  const aggregate = values => ({ p50: quantile(values, 0.5), p95: quantile(values, 0.95), max: order(values).at(-1) ?? null });
  const captures = result.attempts.map(row => row.capture ?? {});
  const imports = result.attempts.map(row => row.import ?? {});
  const phases = rows => Object.fromEntries([...new Set(rows.flatMap(row => Object.keys(row.phaseMs ?? {})))].sort()
    .map(name => [name, aggregate(rows.map(row => row.phaseMs?.[name]))]));
  const eligible = result.attempts.filter(row => row.eligible).length;
  return { eligible, attempted: result.attempts.length, capturePhaseMs: phases(captures), importPhaseMs: phases(imports),
    traceBytes: aggregate(captures.map(row => row.compressedBytes)), serverRssBytes: aggregate(captures.map(row => row.peakServerRssBytes)),
    localGate: values.pilot ? 'pilot-only' : eligible === expected ? 'pass' : 'fail', atlasGate: 'blocked' };
}

let sessionId;
try {
  await new Promise((ready, fail) => { site.once('error', fail); site.listen(0, '127.0.0.1', ready); });
  const origin = `http://127.0.0.1:${site.address().port}`;
  const input = scenario(origin);
  result.scenario = { ...input, startUrl: '<owned-loopback>/?workload=graphics&history=no' };
  await client.connect(transport, { timeout: 7000 });
  result.capabilities = await call('debug_capabilities', {});
  result.connect = await job('debug_connect', { url: origin, revision });
  sessionId = result.connect.result?.sessionId;
  assert(sessionId, 'Connection did not open an owned Chrome session');
  for (let index = 0; index < expected; index++) {
    const row = { index: index + 1, eligible: false };
    result.attempts.push(row);
    latestMeasurement = undefined;
    try {
      const observed = await job('debug_record', { sessionId, scenario: input, capture: 'cdp-full', requestId: `local-direct-${index + 1}` });
      row.job = observed;
      const runId = observed.result?.runIds?.[0];
      if (!runId) continue;
      const { manifest: published } = await call('debug_inspect', { runId, refId: runId });
      assert.equal(published.captureMode, 'cdp-full');
      assert.match(runId, /^run-[a-f0-9-]{36}$/);
      const runPath = join(store, 'runs', runId);
      const { environment, status, reason, assertions, artifacts, traceCapture, traceImport } =
        JSON.parse(await readFile(join(runPath, 'manifest.json'), 'utf8'));
      row.run = { id: runId, status, reason, assertions: assertions.map(({ id, status: state }) => ({ id, status: state })),
        artifacts: artifacts.map(({ id, kind, bytes, sha256 }) => ({ id, kind, bytes, sha256 })),
        browserVersion: environment.browserVersion, perfettoVersion: environment.perfettoVersion };
      row.capture = traceCapture;
      row.import = traceImport;
      const normalized = artifacts.find(artifact => artifact.kind === 'evidence');
      if (normalized) {
        const evidence = JSON.parse(await readFile(join(runPath, 'normalized.json'), 'utf8'));
        row.coverage = evidence.coverage.map(({ sourceId, status: state, observedCount }) => ({ sourceId, status: state, observedCount }));
      }
      const item = latestMeasurement;
      if (item) row.workload = { status: item.status, renderer: item.renderer, markers: item.markers,
        historyWrites: item.historyWrites, frames: item.timestamps?.length, durationMs: item.timestamps?.at(-1) - item.timestamps?.[0] };
      const trace = artifacts.find(artifact => artifact.kind === 'trace');
      row.eligible = status === 'completed' && assertions.length === 2 && assertions.every(assertion => assertion.status === 'pass') &&
        row.capture?.status === 'complete' && row.capture.eventCount > 0 && trace?.sha256 === row.capture.artifact?.sha256 &&
        row.import?.status === 'complete' && row.import.sliceCount > 0 && row.workload?.status === 'ready' && row.workload.markers === 302 &&
        row.coverage?.some(source => source.sourceId === 'chrome-trace' && source.status === 'complete' && source.observedCount > 0);
    } catch (error) { row.error = { name: error.name, code: error.code }; }
    finally { await save(); }
  }
} catch (error) {
  result.runnerError = { name: error.name, code: error.code, message: error.message };
  process.exitCode = 1;
} finally {
  try { if (sessionId) result.close = await job('debug_close', { sessionId }); }
  catch (error) { result.close = { name: error.name, code: error.code }; }
  finally {
    if (values.pilot && result.capabilities) {
      try {
        const resource = await client.readResource({ uri: 'debug://usage' }, { timeout: 5000 });
        const { byOperation = {} } = JSON.parse(resource.contents[0]?.text ?? '{}');
        const names = ['capture', 'prepare', 'start', 'finalize', 'streamDrainAndGzip', 'closeStream', 'validate', 'commit', 'query'];
        result.audit = Object.fromEntries(names.map(name => [name, byOperation[`upstream:trace.${name}`] ?? null]));
      } catch (error) { result.audit = { unavailable: true, name: error.name, code: error.code }; }
    }
    await client.close();
    await new Promise(ready => site.close(ready));
    result.rpcErrors = rpcErrors;
    result.summary = summarize();
    result.sourceStable = (await Promise.all(sources.map(async file =>
      digest(await readFile(join(root, 'packages/server/src', file))) === sourceHashes[file]))).every(Boolean);
    if (!result.sourceStable) result.summary.localGate = 'invalid-source-changed';
    if (!values.pilot && result.summary.localGate !== 'pass') process.exitCode = 1;
    await save();
    console.log(JSON.stringify({ resultFile: resultPath, summary: result.summary }));
  }
}
