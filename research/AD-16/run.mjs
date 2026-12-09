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

const { values, positionals } = parseArgs({ allowPositionals: true, options: { smoke: { type: 'boolean' } } });
const [chromePath, output = 'artifacts/AD-16'] = positionals;
assert(chromePath, 'Usage: node research/AD-16/run.mjs <trusted-chrome> [private-output-root] [--smoke]');
const root = resolve(import.meta.dirname, '..', '..');
const tracked = ['memory-contract.mjs', 'memory-capture.mjs', 'heap-analyzer.mjs', 'browser.mjs', 'service.mjs', 'storage/store.mjs', 'mcp.mts'];
const fingerprints = async () => Object.fromEntries(await Promise.all(tracked.map(async path => [path,
  createHash('sha256').update(await readFile(join(root, 'packages/server/src', path))).digest('hex')])));
const before = await fingerprints();
const baseRevision = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
const fixture = await readFile(new URL('./fixture.html', import.meta.url));
const outputRoot = resolve(output);
await mkdir(outputRoot, { recursive: true });
const directory = await mkdtemp(join(outputRoot, 'run-'));
const outPath = join(directory, 'result.json');
const result = { schemaVersion: 1, baseRevision, sourceHashes: before,
  fixtureSha256: createHash('sha256').update(fixture).digest('hex'), design: values.smoke ? 'smoke' : 'controlled-cases',
  environment: { node: process.version, os: platform(), arch: arch(), osRelease: release() }, rows: [] };
const oracle = [];
const canary = 'private-heap-sentinel-ad16-73c5';
const site = createServer(async (request, response) => {
  if (request.method === 'POST' && request.url === '/oracle') {
    let payload = '';
    for await (const chunk of request) {
      payload += chunk;
      if (payload.length > 4096) { response.writeHead(413).end(); return; }
    }
    try { oracle.push(JSON.parse(payload)); } catch { response.writeHead(400).end(); return; }
    response.writeHead(204).end();
  } else if (request.url?.startsWith('/?case=')) {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }).end(fixture);
  } else response.writeHead(404).end();
});

const client = new Client({ name: 'agentic-debugger-ad16-local-fixture', version: '1.0.0' });
const storeDir = join(directory, 'store');
function launch(readOnly = false) {
  return new StdioClientTransport({ command: process.execPath, cwd: root, stderr: 'ignore', env: ownedEnvironment(),
    args: [join(root, 'packages/server/dist/cli.mjs'), '--chrome-path', resolve(chromePath), '--store-dir', storeDir, '--offline',
      ...(readOnly ? ['--read-only'] : [])] });
}
const save = () => writeFile(outPath, `${JSON.stringify(result, null, 2)}\n`);

async function invoke(name, args, current = client) {
  const reply = await current.callTool({ name, arguments: args }, { timeout: 42000 });
  assert(!JSON.stringify(reply).includes(canary), 'Heap value appeared in a public response');
  if (reply.isError) throw Object.assign(new Error(`${name}: ${reply.structuredContent?.error?.code ?? 'tool-error'}`),
    { code: reply.structuredContent?.error?.code });
  return reply.structuredContent;
}

async function job(name, args) {
  const { jobId } = await invoke(name, args);
  const started = performance.now();
  const phases = [];
  while (performance.now() - started < 185000) {
    const state = await invoke('debug_status', { jobId });
    if (state.phase && phases.at(-1)?.name !== state.phase) phases.push({ name: state.phase, elapsedMs: performance.now() - started });
    if (state.terminal) return { state: state.state, result: state.result, error: state.error, phases, elapsedMs: performance.now() - started };
    await delay(100);
  }
  await invoke('debug_cancel', { jobId });
  throw new Error('Memory job exceeded the fixture polling deadline');
}

function scenario(url, name, button, visible) {
  return { schemaVersion: 1, name, startUrl: url, measurement: { maxCaptureMs: 12000, settleMs: 80 }, steps: [
    { id: 'perform', action: 'click', locator: { css: button } },
    { id: 'ready', action: 'waitFor', condition: { kind: 'textVisible', text: visible } },
  ], assertions: [{ id: 'visible', kind: 'textVisible', text: visible }, { id: 'error-free', kind: 'noPageErrors' }] };
}

function reference(artifactId, stage) { return { artifactId, stage }; }

async function open(url) {
  const connected = await job('debug_connect', { url, revision: baseRevision });
  assert(connected.result?.sessionId, `No managed session: ${connected.error?.code}`);
  return connected.result.sessionId;
}

async function series(origin, fixtureCase, className) {
  const url = `${origin}/?case=${fixtureCase}`;
  const index = oracle.length;
  const row = { fixtureCase, kind: 'three-snapshots' };
  result.rows.push(row);
  let sessionId;
  try {
    sessionId = await open(url);
    const load = scenario(url, `${fixtureCase} load`, '#open', 'Opened');
    const cleanup = scenario(url, `${fixtureCase} cleanup`, '#close', 'Closed');
    if (fixtureCase === 'cache' || fixtureCase === 'matrix') {
      load.steps.push(...cleanup.steps.map(step => ({ ...step, id: `teardown-${step.id}` })));
      load.assertions = cleanup.assertions;
    }
    row.job = await job('debug_memory', { mode: 'three-snapshots', sessionId, repeats: 8, gc: 'explicit-before-each', load, cleanup });
    const artifactId = row.job.result?.artifactId;
    assert(artifactId, 'Memory job has no artifact reference');
    row.artifact = await invoke('debug_memory', { mode: 'read', artifactId });
    assert.equal(row.artifact.status, 'complete');
    const raw = JSON.parse(await readFile(join(storeDir, 'memory', artifactId, 'manifest.json'), 'utf8'));
    row.privateDigestEvidence = raw.stages.map(({ stage, sha256, bytes }) => ({ stage, sha256, bytes }));
    if (fixtureCase === 'listener') {
      const privateSnapshot = await readFile(join(storeDir, 'memory', artifactId, 'S2.heapsnapshot'), 'utf8');
      row.privateCanaryCaptured = privateSnapshot.includes(canary);
      assert(row.privateCanaryCaptured, 'Fixture canary did not enter the private heap');
    }
    const links = Object.fromEntries(['S0', 'S1', 'S2'].map(stage => [stage, reference(artifactId, stage)]));
    row.comparisons = [];
    for (const [from, to] of [['S0', 'S1'], ['S1', 'S2'], ['S0', 'S2']]) {
      row.comparisons.push(await invoke('debug_memory', { mode: 'compare', baseline: links[from], current: links[to],
        ...(className && { matchClass: className }) }));
    }
    if (className) {
      row.classes = await invoke('debug_memory', { mode: 'classes', snapshot: links.S2, matchClass: className });
      if (row.classes.items.length) {
        row.instances = await invoke('debug_memory', { mode: 'instances', snapshot: links.S2, classId: row.classes.items[0].id,
          limit: fixtureCase === 'detached' ? 12 : 3 });
        for (const instance of row.instances.items) {
          row.retaining = await invoke('debug_memory', { mode: 'retainers', snapshot: links.S2,
            nodeId: instance.id, maxNodes: 64, maxDepth: 12 });
          if (fixtureCase !== 'detached' || row.retaining.node?.detachedness === 2) break;
        }
      }
    }
    row.exactStages = row.artifact.stages.length === 3 && row.comparisons.every(item => item.comparison === 'same-namespace');
  } catch (error) { row.error = { name: error.name, code: error.code, message: error.message }; }
  finally {
    if (sessionId) row.closed = await job('debug_close', { sessionId }).catch(error => ({ code: error.code }));
    row.oracle = oracle.slice(index);
    await save();
  }
}

async function allocations(origin, activity) {
  const url = `${origin}/?case=transient`;
  const index = oracle.length;
  const row = { fixtureCase: activity, kind: 'sampling' };
  let sessionId;
  result.rows.push(row);
  try {
    sessionId = await open(url);
    row.job = await job('debug_memory', { mode: 'sampling', sessionId, samplingInterval: 32768, inclusion: 'minor-and-major',
      scenario: scenario(url, `Allocation ${activity}`, `#${activity}`, 'Allocation done') });
    row.artifact = await invoke('debug_memory', { mode: 'read', artifactId: row.job.result.artifactId });
    assert.equal(row.artifact.status, 'complete');
  } catch (error) { row.error = { name: error.name, code: error.code, message: error.message }; }
  finally {
    if (sessionId) row.closed = await job('debug_close', { sessionId }).catch(error => ({ code: error.code }));
    row.oracle = oracle.slice(index);
    await save();
  }
}

function acceptance() {
  const rows = Object.fromEntries(result.rows.map(row => [row.fixtureCase, row]));
  const after = key => rows[key]?.oracle.at(-1);
  const classes = key => rows[key]?.classes;
  const count = key => classes(key)?.items[0]?.count ?? (classes(key)?.namedSearch?.bounded === false ? 0 : undefined);
  const sample = key => rows[key]?.artifact?.stages[0]?.sampling;
  const released = key => rows[key]?.comparisons[0]?.items[0]?.addedCount === 8 &&
    rows[key]?.comparisons[1]?.items[0]?.removedCount === 8 && rows[key]?.comparisons[1]?.items[0]?.addedCount === 0;
  return {
    listener: count('listener') >= 8 && after('listener')?.liveListeners === 8 && rows.listener.retaining?.immediate.length > 0,
    listenerCleanup: released('listener-fixed') && after('listener-fixed')?.liveListeners === 0,
    detached: rows.detached?.retaining?.node?.detachedness === 2 && after('detached')?.detached === 8,
    detachedCleanup: after('detached-fixed')?.detached === 0 && after('detached-fixed')?.visibleNodes === 0,
    closure: count('closure') >= 8 && after('closure')?.closures === 8 && rows.closure.retaining?.immediate.length > 0,
    closureCleanup: released('closure-fixed') && after('closure-fixed')?.closures === 0,
    cache: count('cache') === 2 && rows.cache?.oracle.filter(entry => entry.phase === 'closed' && entry.operations >= 2)
      .every(entry => entry.cache === 2 && entry.visibleNodes === 0),
    churn: count('transient') <= 1 && sample('churn')?.samples >= 25 && sample('churn')?.sampledBytes > 5 * sample('reuse')?.sampledBytes &&
      after('churn')?.checksum === after('reuse')?.checksum,
    matrix: count('matrix') === 2 && after('matrix')?.cache === 2 && rows.matrix.exactStages,
    wasmScope: after('wasm')?.wasmOracleBytes === 9 * 65536 && rows.wasm?.artifact?.coverage.wasm === 'unavailable',
    privacy: rows.listener?.privateCanaryCaptured === true,
  };
}

try {
  await new Promise((ready, fail) => { site.once('error', fail); site.listen(0, '127.0.0.1', ready); });
  const origin = `http://127.0.0.1:${site.address().port}`;
  await client.connect(launch(), { timeout: 5000 });
  result.capabilities = (await invoke('debug_capabilities', {})).backends.cdpMemory;
  const cases = values.smoke ? [['listener', 'ListenerPayload']] : [
    ['listener', 'ListenerPayload'], ['listener-fixed', 'ListenerPayload'], ['detached', 'Detached <button>'], ['detached-fixed', '<button>'],
    ['closure', 'ClosurePayload'], ['closure-fixed', 'ClosurePayload'], ['cache', 'CachePayload'],
    ['transient', 'TransientPayload'], ['matrix', 'MatrixPayload'], ['wasm'],
  ];
  for (const [fixtureCase, className] of cases) await series(origin, fixtureCase, className);
  await allocations(origin, 'churn');
  await allocations(origin, 'reuse');
  await client.close();
  const saved = result.rows.find(row => row.artifact?.status === 'complete' && row.kind === 'three-snapshots');
  if (saved) {
    const offline = new Client({ name: 'agentic-debugger-ad16-offline', version: '1.0.0' });
    await offline.connect(launch(true), { timeout: 5000 });
    try {
      result.offline = await invoke('debug_memory', { mode: 'compare', baseline: reference(saved.artifact.artifactId, 'S0'),
        current: reference(saved.artifact.artifactId, 'S2'), limit: 4 }, offline);
    } finally { await offline.close(); }
  }
  if (!values.smoke) result.checks = acceptance();
  if (result.rows.some(row => row.error)) process.exitCode = 1;
} catch (error) {
  result.runnerError = { name: error.name, code: error.code, message: error.message };
  process.exitCode = 1;
} finally {
  await client.close();
  await new Promise(ready => site.close(ready));
  result.sourceStable = JSON.stringify(await fingerprints()) === JSON.stringify(before);
  await save();
  console.log(JSON.stringify({ resultFile: outPath, rows: result.rows.map(row => ({ fixtureCase: row.fixtureCase,
    complete: row.artifact?.status, error: row.error, exactStages: row.exactStages })), offline: result.offline?.comparison }));
}
