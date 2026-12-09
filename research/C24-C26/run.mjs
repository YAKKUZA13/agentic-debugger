import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { arch, platform, release } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

const root = resolve(import.meta.dirname, '..', '..');
const [chromePath, output = 'artifacts/C24-C26'] = process.argv.slice(2);
assert(chromePath, 'Usage: node research/C24-C26/run.mjs <trusted-local-chrome> [private-output-root]');
const outputRoot = resolve(output);
await mkdir(outputRoot, { recursive: true });
const folder = await mkdtemp(join(outputRoot, 'run-'));
const resultPath = join(folder, 'result.json');
const fixture = await readFile(new URL('./fixture.html', import.meta.url));
const script = await readFile(new URL('./calculate.js', import.meta.url));
const digest = data => createHash('sha256').update(data).digest('hex');
const inputs = [
  'packages/server/src/cpu-profile.mjs', 'packages/server/src/browser.mjs',
  'packages/server/src/analysis/index.mjs', 'packages/server/src/service.mjs',
  'packages/server/src/storage/store.mjs', 'research/C24-C26/run.mjs',
];
const sourceHashes = Object.fromEntries(await Promise.all(inputs.map(async path => [path, digest(await readFile(join(root, path)))])));
const result = {
  schemaVersion: 1, cases: ['C24', 'C26'],
  sourceRevision: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim(),
  environment: { os: platform(), arch: arch(), osRelease: release(), node: process.version },
  sourceHashes,
  fixture: { htmlSha256: digest(fixture), scriptSha256: digest(script), classifier: 'sampled main CPU only' },
  preregistered: { baselineHotPathMinWeightMs: 25, maxMemoizedFraction: 0.6, parity: 'independent matrix checksum', maxCacheEntries: 32 },
  attempts: [], result: 'running',
};

function expectedChecksum() {
  const results = Array.from({ length: 32 }, (_, index) => {
    let n = (7521 + index) ^ 822;
    for (let i = 0; i !== 50_000; i++) n = (Math.imul(n ^ i, 1664525) + 1013904223) | 0;
    return n;
  });
  let check = 0;
  for (let i = 0; i !== 2400; i++) check = (check + Math.imul(results[i % results.length], i)) | 0;
  return check;
}

let condition = 'repeated';
const pages = { '/': ['text/html', fixture], '/calculate.js': ['text/javascript', script] };
const oracle = [];
const site = createServer(async (request, response) => {
  if (request.url === '/oracle' && request.method === 'POST') {
    let payload = '';
    for await (const part of request) {
      payload += part;
      if (payload.length > 1024) return void response.writeHead(413).end();
    }
    oracle.push(JSON.parse(payload));
    response.writeHead(204).end();
    return;
  }
  const page = pages[request.url];
  if (page) response.writeHead(200, { 'content-type': page[0], 'cache-control': 'no-store' }).end(page[1]);
  else if (request.url === '/condition') response.writeHead(200, { 'content-type': 'text/plain', 'cache-control': 'no-store' }).end(condition);
  else response.writeHead(404).end();
});
const client = new Client({ name: 'agentic-debugger-cpu-control', version: '1.0.0' });
const store = join(folder, 'store');
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [join(root, 'packages/server/dist/cli.mjs'), '--chrome-path', resolve(chromePath), '--offline',
    '--perfetto-path', join(folder, 'intentionally-missing-perfetto'), '--store-dir', store],
  cwd: root, stderr: 'ignore',
});

async function call(name, args) {
  const response = await client.callTool({ name, arguments: args }, { timeout: 5000 });
  if (response.isError) throw new Error(name + ' ' + response.structuredContent.error.code);
  return response.structuredContent;
}

async function job(tool, args) {
  const { jobId } = await call(tool, args);
  const deadline = performance.now() + 40_000;
  do {
    const row = await call('debug_status', { jobId });
    if (row.terminal) return row;
    await delay(50);
  } while (performance.now() < deadline);
  await call('debug_cancel', { jobId });
  throw new Error(tool + ' deadline exceeded');
}

async function rows(runId, queryId) {
  let cursor;
  const items = [];
  do {
    const page = await call('debug_query', { runId, queryId, parameters: { topK: 1000 }, limit: 10, cursor });
    items.push(...page.rows);
    cursor = page.nextCursor;
    assert.equal(page.truncated, Boolean(cursor));
  } while (cursor && items.length < 1000);
  return items;
}

async function save() {
  await writeFile(resultPath, JSON.stringify(result, null, 2) + '\n');
}

let sessionId;
let connected;
try {
  await new Promise((ok, failed) => { site.once('error', failed); site.listen(0, '127.0.0.1', ok); });
  await client.connect(transport, { timeout: 5000 });
  connected = true;
  const origin = 'http://127.0.0.1:' + site.address().port;
  const connection = await job('debug_connect', { url: origin, revision: 'cpu-fixture-v1' });
  assert.equal(connection.state, 'succeeded');
  sessionId = connection.result.sessionId;
  const expected = 'Finished ' + expectedChecksum();
  const scenario = {
    schemaVersion: 1, name: 'matrix-preparation-controlled-parity', startUrl: origin,
    viewport: { width: 800, height: 600 }, measurement: { warmupRuns: 1, maxCaptureMs: 5000, settleMs: 50 },
    steps: [
      { id: 'ready', action: 'waitFor', condition: { kind: 'textVisible', text: 'Ready' }, timeoutMs: 2000 },
      { id: 'start', action: 'click', locator: { css: '#start' } },
      { id: 'done', action: 'waitFor', condition: { kind: 'textVisible', text: expected }, timeoutMs: 3000 },
    ],
    assertions: [{ id: 'parity', kind: 'textVisible', text: expected }, { id: 'no-errors', kind: 'noPageErrors' }],
  };
  for (const name of ['repeated', 'memoized']) {
    condition = name;
    const row = { arm: name };
    const oracleStart = oracle.length;
    result.attempts.push(row);
    try {
      const capture = await job('debug_record', { sessionId, scenario, capture: 'cpu', requestId: 'cpu-' + name });
      row.job = { state: capture.state, code: capture.error?.code ?? null, runId: capture.result?.runIds?.[0] };
      assert.equal(capture.state, 'succeeded');
      const runId = row.job.runId;
      const { manifest } = await call('debug_inspect', { runId, refId: runId });
      const diagnosis = await job('debug_diagnose', { runId, focus: 'cpu' });
      const { report } = await call('debug_inspect', { runId, refId: diagnosis.result.reportId });
      row.coverage = report.coverage.map(({ sourceId, status, scope, limits, reasons }) => ({ sourceId, status, scope, limits, reasons }));
      row.findingRules = report.findings.map(item => item.ruleId);
      assert.equal(row.coverage.find(item => item.sourceId === 'cdp-cpu').status, 'complete');
      assert.equal(row.coverage.find(item => item.sourceId === 'perfetto').status, 'not-applicable');
      assert.ok(row.findingRules.every(rule => !rule.includes('gpu')));
      const rawManifest = JSON.parse(await readFile(join(store, 'runs', runId, 'manifest.json'), 'utf8'));
      const profileArtifact = rawManifest.artifacts.find(item => item.kind === 'cpu-profile');
      const bytes = await readFile(join(store, 'runs', runId, 'cpu-profile.json'));
      assert.equal(digest(bytes), profileArtifact.sha256);
      const profile = JSON.parse(bytes.toString('utf8'));
      const nativeWeightUs = profile.timeDeltas.reduce((total, delta) => total + delta, 0);
      assert.equal(nativeWeightUs, row.coverage.find(item => item.sourceId === 'cdp-cpu').limits.sampledUs);
      assert.equal(profile.samples.length, profile.timeDeltas.length);
      row.profile = { artifactId: profileArtifact.id, sha256: profileArtifact.sha256, bytes: profileArtifact.bytes,
        chrome: rawManifest.environment.browserVersion, samples: profile.samples.length, nativeWeightUs };
      row.assertions = manifest.assertions;
      const functions = await rows(runId, 'cpu.topFunctions');
      const stacks = await rows(runId, 'cpu.callStacks');
      const matching = functions.filter(item => item.label === 'matrixHotPath');
      row.hotPath = { samples: matching.reduce((sum, item) => sum + item.metrics.selfSamples.value, 0),
        sampledWeightMs: matching.length ? matching.reduce((sum, item) => sum + item.metrics.selfWeight.value, 0) : null };
      row.hotStack = stacks.find(item => item.data?.frames?.includes('matrixHotPath'))?.data.frames;
      row.topFunctions = functions.filter(item => item.label).slice(0, 5).map(
        ({ label, metrics }) => ({ label, selfWeightMs: metrics.selfWeight.value, selfSamples: metrics.selfSamples.value }));
      row.oracle = oracle.slice(oracleStart);
      assert.equal(row.oracle.length, 2);
      assert.ok(row.oracle.every(item => item.checksum === expectedChecksum() && item.cacheEntries === (name === 'memoized' ? 32 : 0)));
      const exported = await job('debug_export', { runIds: [runId] });
      assert.equal(exported.state, 'succeeded');
      assert.equal((await readdir(join(store, 'exports', exported.result.artifactId))).some(file => file.endsWith('.cpuprofile')), false);
    } finally { await save(); }
  }

  const [before, after] = result.attempts;
  assert.ok(before.hotPath.sampledWeightMs >= result.preregistered.baselineHotPathMinWeightMs);
  assert.ok(before.hotStack);
  assert.ok(after.hotPath.sampledWeightMs === null ||
    after.hotPath.sampledWeightMs / before.hotPath.sampledWeightMs <= result.preregistered.maxMemoizedFraction);
  result.result = 'passed';
} catch (error) {
  result.result = 'failed';
  result.failure = error.message;
  process.exitCode = 1;
} finally {
  try {
    if (sessionId) result.cleanup = (await job('debug_close', { sessionId })).state;
  } finally {
    if (connected) await client.close();
    if (site.listening) await new Promise(done => site.close(done));
    await save();
    console.log(JSON.stringify({ result: result.result, path: resultPath, failure: result.failure }));
  }
}
