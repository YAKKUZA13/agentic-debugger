import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import ts from 'typescript';
import { buildStaticIndex } from '../src/build-static-index.mjs';
import { queryStaticHotPaths } from '../src/analysis/static-correlation.mjs';
import { normalizeCpuProfile } from '../src/cpu-profile.mjs';
import { hashBytes } from '../src/evidence/index.mjs';
import { loadStaticIndex, staticRules } from '../src/static-index.mjs';
import { ArtifactStore } from '../src/storage/store.mjs';

const origin = 'http://127.0.0.1:8080';
const revision = 'static-test-revision';
const cli = process.env.AGENTIC_DEBUGGER_STATIC_TEST_CLI ?? fileURLToPath(new URL('../dist/cli.mjs', import.meta.url));
const runCli = promisify(execFile);

async function workspace(t) {
  const parent = await realpath(tmpdir());
  const directory = await mkdtemp(join(parent, 'static-performance-test-'));
  const cleanups = [];
  t.after(async () => {
    try { for (const cleanup of cleanups.reverse()) await cleanup(); }
    finally {
      const target = await realpath(directory);
      if (dirname(target) === parent && basename(target).startsWith('static-performance-test-')) await rm(target, { recursive: true, force: true });
    }
  });
  return { root: directory, cleanups };
}

const positive = `import { mat4 as matrix } from 'gl-matrix';
const cache = new Map();
const worker = new Worker('fixture-worker.js');
const canvas = document.querySelector('canvas');
const gl = canvas.getContext('webgl2');
const alias = gl;
const el = document.getElementById('sample');
function receive() {}
function render(input) {
  new Box(input); // render-loop-allocation
}
requestAnimationFrame(render);
export function workload(key) {
  const output = matrix.create();
  const left = matrix.create();
  const right = matrix.create();
  for (let i = 0; i < 10; i++) {
    new Box(i); // allocation-in-loop
    matrix.multiply(output, left, right);
    matrix.multiply(output, left, right); // repeated-matrix-computation
  }
  alias.readPixels(0, 0, 1, 1, 0, 0, null); // webgl-sync-readback
  el.classList.add('sample');
  const width = el.offsetWidth; // layout-read-after-write
  cache.set(key, width); // unbounded-cache
  el.addEventListener('change', receive, { capture: true }); // listener-lifecycle
  const texture = gl.createTexture(); // webgl-resource-lifecycle
  const bytes = new Float32Array(16_384);
  worker.postMessage({ bytes }); // worker-message-copy
}
`;

const negative = `import { mat4 as matrix } from 'gl-matrix';
const cache = new Map();
const worker = new Worker('fixture-worker.js');
const canvas = document.querySelector('canvas');
const gl = canvas.getContext('webgl2');
const alias = gl;
const el = document.getElementById('sample');
const other = document.getElementById('other');
function receive() {}
const requestAnimationFrame = callback => callback();
requestAnimationFrame(() => new Box());
export function workload(key, gl) {
  const output = matrix.create();
  const right = matrix.create();
  for (let i = new Box(); i < 10; i++) {
    const deferred = () => new Box(i);
    matrix.multiply(output, output, right);
    matrix.multiply(output, output, right);
  }
  gl.readPixels(0, 0, 1, 1, 0, 0, null);
  el.className = 'sample';
  other.getBoundingClientRect();
  el.className = 'other';
  sideEffect();
  const width = el.offsetWidth;
  cache.set(key, width);
  if (cache.size > 10) cache.clear();
  el.addEventListener('change', receive, { once: true });
  el.addEventListener('change', receive, { capture: true });
  el.removeEventListener('change', receive, true);
  el.addEventListener('change', receive, { signal: controller.signal });
  const texture = alias.createTexture();
  alias.deleteTexture(texture);
  const bytes = new Float32Array(16384);
  worker.postMessage({ bytes }, [bytes.buffer]);
  worker.postMessage(new Uint8Array(1024), []);
}
`;

test('all performance rules match their source positions and reject lexical and cleanup controls', async t => {
  const { root } = await workspace(t);
  await writeFile(join(root, 'positive.ts'), positive);
  await writeFile(join(root, 'negative.mjs'), negative);
  await writeFile(join(root, 'broken.ts'), 'export function incomplete( {');
  await writeFile(join(root, 'invalid.js'), Buffer.from([255]));
  const index = await buildStaticIndex(root, { revision, origin });
  assert.deepEqual(index.skipped, { oversized: 0, syntaxErrors: 1, invalidEncoding: 1 });
  assert.deepEqual(index.files.find(file => file.file === 'negative.mjs').findings, []);
  const findings = index.files.find(file => file.file === 'positive.ts').findings;
  assert.deepEqual(findings.map(item => item.rule).sort(), [...staticRules].sort());
  for (const finding of findings) assert.ok(positive.split('\n')[finding.location.start.line - 1].endsWith(`// ${finding.rule}`));
  assert.deepEqual(await buildStaticIndex(root, { revision, origin }), index);
  const saved = join(root, 'index.json');
  await writeFile(saved, JSON.stringify(index));
  assert.deepEqual(await loadStaticIndex(saved), index);
  index.files[0].sha256 = 'a'.repeat(64);
  await writeFile(saved, JSON.stringify(index));
  await assert.rejects(loadStaticIndex(saved), { code: 'UNSAFE_ARTIFACT' });
});

const source = `function workload() {
  function nested() { for (;;) new Nested(); }
  for (let i = 0; i < 2; i++) { new First(); new Second(); }
  consume(cold);
}
function cold() { for (;;) new Cold(); }
`;
const generated = 'function bundled() { work(); }\n//# sourceMappingURL=app.js.map\n';

async function storeRun(store, path, text, { runRevision = revision, scriptOrigin = origin, mapped = false, changeScope = false, changeClock = false, changeRef = false } = {}) {
  const { runId } = await store.beginRun({ captureMode: 'cpu', revision: runRevision });
  const frame = (functionName, scriptId, url, lineNumber, columnNumber) => ({ functionName, scriptId, url, lineNumber, columnNumber });
  const raw = { startTime: 1000, endTime: 33000,
    nodes: [{ id: 1, callFrame: frame('(root)', '0', '', -1, -1), children: [2, 3, 4] },
      { id: 2, callFrame: frame('workload', '1', `${scriptOrigin}/${path}`, 0, 0) },
      { id: 3, callFrame: frame('cold', '1', `${scriptOrigin}/${path}`, 5, 0) },
      { id: 4, callFrame: frame('(idle)', '0', '', -1, -1) }],
    samples: [...Array(24).fill(2), 3, 4, 4, 4, 4, 4, 4], timeDeltas: Array(31).fill(1000) };
  const cpu = normalizeCpuProfile(runId, raw, { targetId: 'target-test', isolateId: 'test', origin: scriptOrigin, stable: true,
    scripts: new Map([['1', { url: `${scriptOrigin}/${path}`, scriptSha256: hashBytes(text), expectsSourceMap: mapped, localSourceMap: mapped }]]) });
  if (changeScope) cpu.observations[0].context = { ...cpu.observations[0].context, threadId: 'isolate-other' };
  if (changeClock) {
    cpu.clocks.push({ ...cpu.clocks[0], clockId: 'other-native-clock' });
    cpu.observations[0].context = { ...cpu.observations[0].context, clockId: 'other-native-clock' };
  }
  if (changeRef) cpu.observations[0].sourceRefs = [];
  await store.finalizeRun(runId, { status: 'completed', cpuProfile: raw, durationMs: 25,
    assertions: [{ id: 'check', kind: 'noPageErrors', status: 'pass' }], evidence: { ...cpu, coverage: [cpu.coverage] } });
  return runId;
}

test('MCP filters static candidates by verified CPU scope, revision, source digest, and exact mapped location', { timeout: 25000 }, async t => {
  const { root, cleanups } = await workspace(t);
  const src = join(root, 'fixture');
  const storeDir = join(root, 'store');
  const indexPath = join(root, 'index.json');
  const mapPath = join(src, 'app.js.map');
  await mkdir(src);
  await writeFile(join(src, 'direct.js'), source);
  await writeFile(join(src, 'original.ts'), source);
  await mkdir(join(src, 'other'));
  await writeFile(join(src, 'other', 'original.ts'), source);
  await writeFile(join(src, 'app.js'), generated);
  const sourceMap = { version: 3, names: [], sources: ['original.ts'], sourcesContent: [source], mappings: 'AAAA' };
  await writeFile(mapPath, JSON.stringify(sourceMap));
  const ambiguousScript = generated.replace('app.js.map', 'ambiguous.js.map');
  const dense = source.replace('new First(); new Second();', 'new First(); '.repeat(100));
  await writeFile(join(src, 'dense.js'), dense);
  await writeFile(join(src, 'ambiguous.js'), ambiguousScript);
  await writeFile(join(src, 'ambiguous.js.map'), JSON.stringify({ ...sourceMap, mappings: 'AAAA,AAIA' }));
  const output = await runCli(process.execPath, [cli, 'static-index', '--static-root', src, '--static-revision', revision, '--static-origin', origin]);
  await writeFile(indexPath, output.stdout);

  const store = await ArtifactStore.open(storeDir);
  const direct = await storeRun(store, 'direct.js', source);
  const mapped = await storeRun(store, 'app.js', generated, { mapped: true });
  const differentRevision = await storeRun(store, 'direct.js', source, { runRevision: 'old-revision' });
  const differentOrigin = await storeRun(store, 'direct.js', source, { scriptOrigin: 'http://127.0.0.1:8081' });
  const differentScript = await storeRun(store, 'direct.js', source + ' ');
  const wrongScope = await storeRun(store, 'direct.js', source, { changeScope: true });
  const ambiguous = await storeRun(store, 'ambiguous.js', ambiguousScript, { mapped: true });
  const denseRun = await storeRun(store, 'dense.js', dense);
  const wrongClock = await storeRun(store, 'direct.js', source, { changeClock: true });
  const wrongRef = await storeRun(store, 'direct.js', source, { changeRef: true });

  // Two equal-weight profile observations resolve to the same static candidates.
  const index = await loadStaticIndex(indexPath);
  const manifest = await store.getRun(direct);
  const evidence = await store.getEvidence(direct);
  const hot = evidence.observations.find(row => row.data?.profileRole === 'function' && row.metrics.selfWeight.value === 24);
  hot.metrics.selfWeight.value = 12;
  hot.metrics.selfSamples.value = 12;
  const peer = { ...hot, id: hot.id + '-peer' };
  evidence.observations.push(peer);
  evidence.coverage.find(item => item.sourceId === hot.sourceId).observedCount++;
  const options = { limit: 1, verifyProfile: () => store.cpuProfilePath(direct) };
  const page = await queryStaticHotPaths(manifest, evidence, index, options);
  assert.ok(page.nextCursor);
  assert.equal(page.rows[0].evidenceRefs[0].observationId, hot.id);
  evidence.observations.reverse();
  assert.deepEqual(await queryStaticHotPaths(manifest, evidence, index, options), page);
  assert.equal((await queryStaticHotPaths(manifest, { ...evidence, runId: mapped }, index, options)).staticSummary.reason,
    'CPU_EVIDENCE_RUN_MISMATCH');

  const corrupt = await storeRun(store, 'direct.js', source);
  await writeFile(await store.cpuProfilePath(corrupt), '{}');
  await store.close();

  const active = new Client({ name: 'static-correlation-test', version: '1.0.0' });
  cleanups.push(() => active.close());
  await active.connect(new StdioClientTransport({ command: process.execPath,
    args: [cli, '--read-only', '--store-dir', storeDir, '--static-index', indexPath, '--source-map-dir', src] }));
  async function call(name, args) {
    const result = await active.callTool({ name, arguments: args });
    assert.ok(Buffer.byteLength(JSON.stringify(result)) < 32 * 1024);
    return result.structuredContent;
  }
  const query = (runId, page = {}) => call('debug_query', { runId, queryId: 'static.hotPaths', ...page });
  assert.equal((await call('debug_capabilities', {})).backends.staticPerformance.status, 'experimental');
  const first = await query(direct, { limit: 1 });
  assert.equal(first.coverageStatus, 'complete');
  assert.equal(first.staticSummary.correlatedCandidates, 2);
  assert.equal(first.staticSummary.staticCandidates, 114);
  assert.equal(first.staticSummary.unmatchedCandidates, 112);
  assert.deepEqual(first.staticSummary.excludedFrames, { BELOW_HOT_THRESHOLD: 1 });
  assert.equal(first.rows[0].file, 'direct.js');
  assert.equal(first.rows[0].location.start.line, 3);
  assert.equal(first.rows[0].runtime.selfMs, 24);
  assert.equal(first.rows[0].runtime.selfSharePercent, 96);
  const ref = first.rows[0].evidenceRefs[0].observationId;
  assert.equal((await call('debug_inspect', { runId: direct, refId: ref })).observation.id, ref);
  const second = await query(direct, { limit: 1, cursor: first.nextCursor });
  assert.notEqual(second.rows[0].staticId, first.rows[0].staticId);
  const densePage = await query(denseRun, { limit: 1000 });
  assert.equal(densePage.estimatedCount, 100);
  assert.equal(densePage.truncationReason, 'response-byte-limit');
  const denseNext = await query(denseRun, { limit: 1000, cursor: densePage.nextCursor });
  assert.ok(denseNext.rows.length);
  assert.ok(!denseNext.rows.some(row => densePage.rows.some(firstRow => firstRow.staticId === row.staticId)));
  const mappedResult = await query(mapped);
  assert.ok(mappedResult.rows.every(row => row.file === 'original.ts' && row.sourceMapHash));
  assert.deepEqual(mappedResult.rows.map(row => [row.rule, row.location.start.line, row.location.start.column]), [
    ['allocation-in-loop', 3, 33], ['allocation-in-loop', 3, 46],
  ]);
  assert.ok(mappedResult.rows.every(row => row.precision === 'function-containment' && !row.sourceAnchor));
  assert.equal((await query(wrongClock)).staticSummary.reason, 'CPU_SAMPLE_SCOPE_OR_WEIGHT_MISMATCH');
  const unrelated = await query(wrongRef);
  assert.deepEqual(unrelated.rows, []);
  assert.equal(unrelated.staticSummary.excludedFrames.CPU_PROFILE_REF_MISMATCH, 1);
  assert.equal((await query(differentRevision)).staticSummary.reason, 'REVISION_MISMATCH');
  assert.equal((await query(differentOrigin)).staticSummary.reason, 'ORIGIN_MISMATCH');
  assert.equal((await query(differentScript)).staticSummary.excludedFrames.GENERATED_HASH_MISMATCH, 1);
  assert.equal((await query(wrongScope)).staticSummary.reason, 'CPU_SAMPLE_SCOPE_OR_WEIGHT_MISMATCH');
  assert.equal((await query(corrupt)).staticSummary.reason, 'CPU_ARTIFACT_UNVERIFIED');
  assert.equal((await query(mapped, { cursor: first.nextCursor })).error.code, 'INVALID_ARGUMENT');
  await writeFile(mapPath, '{}');
  const staleMap = await query(mapped);
  assert.equal(staleMap.staticSummary.excludedFrames.SOURCE_MAP_UNVERIFIED, 1);
  assert.deepEqual(staleMap.rows, []);
  const ambiguousMap = await query(ambiguous);
  assert.deepEqual(ambiguousMap.rows, []);
  assert.equal(ambiguousMap.staticSummary.excludedFrames.SOURCE_MAP_UNVERIFIED, 1);
});

const chrome = process.env.AGENTIC_DEBUGGER_STATIC_TEST_CHROME;

test('live Chrome correlates hot JavaScript and mapped TypeScript and excludes a rebuilt script', { skip: !chrome, timeout: 60000 }, async t => {
  const { root, cleanups } = await workspace(t);
  const sourceDir = join(root, 'fixture');
  const indexPath = join(root, 'index.json');
  const storeDir = join(root, 'store');
  const script = `// Render fixture with a non-ASCII label: тест
const button = document.querySelector('button');
const status = document.querySelector('output');
function renderHot() {
  const stop = performance.now() + 250;
  const points = [];
  while (performance.now() < stop) {
    points.push(new DOMPoint(1, 2));
    if (points.length > 200) points.length = 0;
  }
  status.textContent = 'Finished';
}
function unused() { for (let i = 0; i < 10; i++) new DOMPoint(); }
button.addEventListener('click', renderHot);
`;
  const compiled = ts.transpileModule(script, { fileName: 'compiled.ts', compilerOptions: {
    target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext, moduleDetection: ts.ModuleDetectionKind.Legacy,
    sourceMap: true, inlineSources: true,
  } });
  let currentScript = script;
  let scriptPath = '/workload.js';
  const site = createServer((request, response) => {
    const javascript = request.url === scriptPath;
    response.writeHead(200, { 'Content-Type': javascript ? 'text/javascript; charset=utf-8' : 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    response.end(javascript ? currentScript :
      `<!doctype html><meta charset="utf-8"><title>Static CPU fixture</title><button>Start</button><output>Ready</output><script src="${scriptPath}"></script>`);
  });
  await new Promise((ok, failed) => { site.once('error', failed); site.listen(0, '127.0.0.1', ok); });
  cleanups.push(() => new Promise(ok => { site.close(ok); site.closeAllConnections(); }));
  const url = `http://127.0.0.1:${site.address().port}`;
  await mkdir(join(sourceDir, 'dist'), { recursive: true });
  await writeFile(join(sourceDir, 'dist', 'workload.js'), script);
  await writeFile(join(sourceDir, 'compiled.ts'), script);
  await writeFile(join(sourceDir, 'dist', 'compiled.js'), compiled.outputText);
  const map = { ...JSON.parse(compiled.sourceMapText), sources: ['../compiled.ts'] };
  await writeFile(join(sourceDir, 'dist', 'compiled.js.map'), JSON.stringify(map));
  const args = ['static-index', '--static-root', sourceDir, '--static-revision', revision, '--static-origin', url,
    '--static-web-root', 'dist', '--static-output', indexPath];
  const indexed = await runCli(process.execPath, [cli, ...args]);
  assert.equal(indexed.stdout, '');
  const client = new Client({ name: 'live-static-correlation-test', version: '1.0.0' });
  cleanups.push(() => client.close());
  await client.connect(new StdioClientTransport({ command: process.execPath,
    args: [cli, '--offline', '--store-dir', storeDir, '--chrome-path', chrome, '--static-index', indexPath, '--source-map-dir', sourceDir] }));
  async function call(name, args) {
    const result = await client.callTool({ name, arguments: args });
    assert.ok(!result.isError, JSON.stringify(result.structuredContent));
    return result.structuredContent;
  }
  async function job(name, args) {
    const { jobId } = await call(name, args);
    const deadline = performance.now() + 22000;
    do {
      const state = await call('debug_status', { jobId });
      if (state.terminal) {
        assert.equal(state.state, 'succeeded', JSON.stringify(state));
        return state.result;
      }
      await delay(50);
    } while (performance.now() < deadline);
    await call('debug_cancel', { jobId });
    assert.fail(`${name} did not complete`);
  }
  const { sessionId } = await job('debug_connect', { url, revision });
  const scenario = { schemaVersion: 1, name: 'hot-and-cold', startUrl: url,
    steps: [{ id: 'click', action: 'click', locator: { css: 'button' } }],
    assertions: [{ id: 'finished', kind: 'textVisible', text: 'Finished' }, { id: 'check', kind: 'noPageErrors' }],
    measurement: { settleMs: 100 } };
  async function queryLatestRun() {
    const { runIds: [runId] } = await job('debug_record', { sessionId, scenario, capture: 'cpu' });
    return call('debug_query', { runId, queryId: 'static.hotPaths' });
  }
  try {
    const match = await queryLatestRun();
    assert.equal(match.staticSummary.staticCandidates, 9);
    assert.equal(match.rows.length, 1, JSON.stringify(match));
    assert.equal(match.rows[0].file, 'dist/workload.js');
    assert.equal(match.rows[0].rule, 'allocation-in-loop');
    assert.equal(match.rows[0].location.start.line, 8);
    assert.ok(match.rows[0].runtime.selfMs >= 5);
    currentScript += '\n// Rebuilt with the same revision label.';
    const changed = await queryLatestRun();
    assert.deepEqual(changed.rows, []);
    assert.ok(changed.staticSummary.excludedFrames.GENERATED_HASH_MISMATCH > 0, JSON.stringify(changed));
    scriptPath = '/compiled.js';
    currentScript = compiled.outputText;
    const mapped = await queryLatestRun();
    assert.equal(mapped.rows.length, 1, JSON.stringify(mapped));
    assert.equal(mapped.rows[0].file, 'compiled.ts');
    assert.ok(mapped.rows[0].sourceMapHash);
    t.diagnostic(JSON.stringify({ hot: match.rows.length, staticCandidates: match.staticSummary.staticCandidates,
      hotSelfMs: match.rows[0].runtime.selfMs, hotSelfSharePercent: match.rows[0].runtime.selfSharePercent,
      changedScriptMatches: changed.rows.length, mappedMatches: mapped.rows.length }));
  } finally { await job('debug_close', { sessionId }); }
});
