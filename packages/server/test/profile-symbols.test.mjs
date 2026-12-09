import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { encodedMappings, TraceMap } from '@jridgewell/trace-mapping';
import { createProfileSymbolResolver } from '../src/analysis/profile-symbols.mjs';
import { buildStaticIndex } from '../src/build-static-index.mjs';
import { normalizeCpuProfile } from '../src/cpu-profile.mjs';
import { identifyBuild } from '../src/evidence/build-identity.mjs';
import { hashBytes } from '../src/evidence/index.mjs';
import { collectMainMemory } from '../src/memory-capture.mjs';
import { ArtifactStore } from '../src/storage/store.mjs';

const origin = 'http://127.0.0.1:8080';
const revision = 'symbols-fixture';
const generated = 'function a(){return b()}function b(){return 1}\n//# sourceMappingURL=app.js.map\n';
const first = '// SOURCE_BODY_CANARY\nfunction same() {\n  function inner() { for (;;) new Item(); }\n  return inner();\n}\n';
const second = 'function same() { return 1; }\n';
const frame = (columnNumber, overrides = {}) => ({ scriptId: '1', functionName: 'RAW_NAME_CANARY', url: origin + '/app.js',
  lineNumber: 0, columnNumber, ...overrides });
const script = { path: 'app.js', scriptSha256: hashBytes(generated), expectsSourceMap: true, localSourceMap: true };
const mapPath = 'app.js.map';

function flat(segments, sources = ['one.ts', 'two.ts']) {
  const names = ['same', 'inner', 'credentialCanary'];
  const mappings = encodedMappings(new TraceMap({ version: 3, names, sources, mappings: [segments] }));
  return { version: 3, names, sources, mappings };
}

function fixtureMap() {
  // The checked points are generated columns 0, 3, 5 and 25. The latter is
  // nested inside two inline sections on the same line.
  return { version: 3, file: 'app.js', sections: [
    { offset: { line: 0, column: 0 }, map: { ...flat([[0, 0, 2, 2, 1], [3, 0, 2, 23, 1], [5, 0, 1, 0, 0], [6, 0, 1, 1, 2]]),
      sourcesContent: [first, second] } },
    { offset: { line: 0, column: 24 }, map: { version: 3, sections: [
      { offset: { line: 0, column: 1 }, map: flat([[0, 1, 0, 0, 0]]) },
    ] } },
  ] };
}

async function setup(t) {
  const dir = await mkdtemp(join(tmpdir(), 'ad-symbols-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = join(dir, 'workspace');
  await mkdir(root);
  await writeFile(join(root, 'app.js'), generated);
  await writeFile(join(root, 'one.ts'), first);
  await writeFile(join(root, 'two.ts'), second);
  async function indexFor(map) {
    await writeFile(join(root, mapPath), JSON.stringify(map));
    const index = await buildStaticIndex(root, { revision, origin });
    const pin = identifyBuild(origin, { revision, assetManifestSha256: hashBytes(generated), staticIndexSha256: index.indexHash });
    return { index, binding: { pin, start: pin.buildId, end: pin.buildId }, sourceMapDir: root };
  }
  return { dir, root, indexFor };
}

test('checked nested maps give exact versioned positions and fail closed', async t => {
  const { root, indexFor } = await setup(t);
  const options = await indexFor(fixtureMap());
  const resolve = createProfileSymbolResolver(options);
  const inner = await resolve(frame(0), script);
  assert.equal(inner.status, 'resolved');
  assert.deepEqual(inner.generated, { path: 'app.js', sha256: hashBytes(generated), line: 1, column: 0 });
  assert.deepEqual(inner.mapped, { path: 'one.ts', line: 3, column: 2, symbol: 'inner' });
  assert.deepEqual(inner.anchor.range.start, { line: 3, column: 3 });
  assert.equal(inner.anchor.sha256, hashBytes(first));
  assert.equal(inner.anchor.buildId, options.binding.pin.buildId);
  assert.equal((await resolve(frame(3), script)).functionRef, inner.functionRef);
  const outer = await resolve(frame(5), script);
  assert.equal(outer.mapped.symbol, 'same');
  assert.equal((await resolve(frame(6), script)).mapped.symbol, undefined);
  assert.notEqual((await resolve(frame(25), script)).functionRef, outer.functionRef);
  assert.deepEqual((await resolve(frame(25), script)).mapped, { path: 'two.ts', line: 1, column: 0, symbol: 'same' });
  assert.equal((await resolve(frame(4), script)).status, 'unmapped');
  assert.equal((await resolve(frame(0, { lineNumber: 1 }), script)).status, 'unmapped');
  assert.equal((await resolve(frame(0, { url: 'https://other.invalid/app.js' }), script)).status, 'denied');
  assert.equal((await resolve(frame(0), { ...script, localSourceMap: false })).status, 'denied');
  assert.equal((await resolve(frame(0), { ...script, scriptSha256: hashBytes('other script') })).status, 'stale');
  const check = (args = options) => createProfileSymbolResolver(args)(frame(0), script);
  assert.equal((await check({ ...options, binding: { ...options.binding, end: undefined } })).status, 'unmapped');
  assert.equal((await check({ ...options, binding: { ...options.binding, end: 'build-' + hashBytes('other') } })).status, 'stale');
  await writeFile(join(root, 'app.js'), generated + ' ');
  assert.equal((await check()).status, 'stale');
  await writeFile(join(root, 'app.js'), generated);
  await writeFile(join(root, mapPath), '{}');
  assert.equal((await check()).status, 'stale');
  await writeFile(join(root, mapPath), JSON.stringify(fixtureMap()));
  await writeFile(join(root, 'one.ts'), first + ' ');
  assert.equal((await check()).status, 'stale');
  await rm(join(root, 'one.ts'));
  assert.equal((await check()).status, 'unmapped');
  await t.test('rejects a source file reached through a symlink', async t => {
    try {
      await symlink(join(root, 'two.ts'), join(root, 'one.ts'));
    } catch (error) {
      if (process.platform !== 'win32' || error.code !== 'EPERM') throw error;
      t.skip('Windows denied creation of a file symlink');
      return;
    }
    try {
      assert.equal((await check()).status, 'unmapped');
    } finally {
      await rm(join(root, 'one.ts'));
    }
  });
  await writeFile(join(root, 'one.ts'), first);

  for (const [map, status] of [
    [{ ...flat([]), mappings: 'g' }, 'unmapped'],
    [flat([[0, 0, 2, 2], [0, 1, 0, 0]]), 'ambiguous'],
    [flat([[0, 0, 0, 0]], ['../outside.ts']), 'denied'],
    [flat([[0, 0, 0, 0]], ['/absolute.ts']), 'denied'],
    [flat([[0, 0, 0, 0]], ['not-in-index.ts']), 'denied'],
    [{ version: 3, sections: [{ offset: { line: 0, column: 0 }, url: 'https://other.invalid/index.map' }] }, 'denied'],
  ]) {
    const rejected = await check(await indexFor(map));
    assert.equal(rejected.status, status);
    assert.equal(rejected.mapped, undefined);
    assert.doesNotMatch(JSON.stringify(rejected), /outside\.ts|absolute\.ts|other\.invalid|SOURCE_BODY_CANARY/);
  }
  await rm(join(root, mapPath));
  const index = await buildStaticIndex(root, { revision, origin });
  assert.equal((await check({ ...options, index })).status, 'stale');
});

test('native CPU and allocation checked queries conserve weights and provide bounded private-store replay through stdio', async t => {
  const { dir, root, indexFor } = await setup(t);
  const { index, binding } = await indexFor(fixtureMap());
  const indexPath = join(dir, 'index.json');
  await writeFile(indexPath, JSON.stringify(index));
  const storeDir = join(dir, 'store');
  const store = await ArtifactStore.open(storeDir);
  const tree = [{ id: 1, callFrame: frame(0), children: [2, 3, 4] },
    { id: 2, callFrame: frame(3) }, { id: 3, callFrame: frame(25) }, { id: 4, callFrame: frame(4) }];
  const raw = { startTime: 0, endTime: 14500, nodes: tree, samples: [2, 2, 2, 2, 3, 3, 3, 4, 4, 4],
    timeDeltas: [1000, 1500, 2000, 2000, 1000, 2000, 2000, 1000, 1000, 1000] };
  let runId;
  let profile;
  try {
    ({ runId } = await store.beginRun({ captureMode: 'cpu', revision, buildPin: binding.pin }));
    const cpu = normalizeCpuProfile(runId, raw, { targetId: 'symbols-target', isolateId: 'symbols-isolate', origin, stable: true,
      scripts: new Map([['1', { ...script, url: frame(0).url }]]) });
    await store.finalizeRun(runId, { status: 'completed', cpuProfile: raw, durationMs: 14.5,
      assertions: [{ id: 'check', kind: 'noPageErrors', status: 'pass' }],
      evidence: { ...cpu, coverage: [cpu.coverage] }, buildObservation: { start: binding.start, end: binding.end } });
    const capture = await store.beginMemoryCapture({ mode: 'sampling' });
    const allocation = { head: { ...tree[0], children: tree.slice(1).map(node => ({ ...node, children: [] })) },
      samples: raw.samples.map((nodeId, i) => ({ nodeId, size: raw.timeDeltas[i] * 2 })) };
    const cdp = new EventEmitter();
    const commands = [];
    const result = await collectMainMemory({
      args: { mode: 'sampling', inclusion: 'live-only', samplingInterval: 32768, scenario: { measurement: { maxCaptureMs: 2000 } } },
      buildPin: binding.pin, buildMonitor: { begin: () => binding.start, end: () => binding.end },
      signal: AbortSignal.timeout(3000), cdp, paths: capture.paths,
      phase: () => {}, prepare: async () => {}, perform: async () => ({ passed: true }),
      close: async () => assert.fail('Unexpected collector failure'),
      document: async () => ({ documentId: 'symbols-document', navigationEpoch: 0 }), sessionTarget: 'symbols-target',
      send: async name => {
        commands.push(name);
        if (name === 'Runtime.getIsolateId') return { id: 'symbols-isolate' };
        if (name === 'HeapProfiler.stopSampling') return { profile: allocation };
        if (name === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main', url: origin } } };
        if (name === 'Debugger.enable') cdp.emit('Debugger.scriptParsed', { scriptId: '1', url: frame(0).url,
          hash: script.scriptSha256, startLine: 0, startColumn: 0, sourceMapURL: mapPath,
          executionContextAuxData: { isDefault: true, frameId: 'main' } });
        return {};
      },
    });
    assert.ok(commands.indexOf('Debugger.enable') > commands.indexOf('HeapProfiler.stopSampling'));
    assert.equal(cdp.listenerCount('Debugger.scriptParsed'), 0);
    assert.deepEqual(commands.filter(name => name.endsWith('.disable')), ['Debugger.disable', 'HeapProfiler.disable']);
    await capture.finish(result.status, undefined, result.notes, { summary: result.summary });
    profile = { artifactId: capture.id };
  } finally { await store.close(); }

  const client = new Client({ name: 'symbols-test', version: '1' });
  const cli = fileURLToPath(new URL('../dist/cli.mjs', import.meta.url));
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [cli, '--read-only',
    '--store-dir', storeDir, '--static-index', indexPath, '--source-map-dir', root] }));
  t.after(() => client.close());
  async function call(name, args) {
    const response = await client.callTool({ name, arguments: args });
    assert.equal(response.isError ?? false, false, JSON.stringify(response));
    assert.ok(Buffer.byteLength(JSON.stringify(response)) < 32 * 1024);
    assert.doesNotMatch(JSON.stringify(response), /SOURCE_BODY_CANARY|RAW_NAME_CANARY|credentialCanary|sourcesContent|timeDeltas/);
    return response.structuredContent;
  }
  const cpu = (queryId = 'cpu.topFunctions', page = {}, parameters = {}) =>
    call('debug_query', { runId, queryId, parameters: { symbolize: true, ...parameters }, ...page });
  const alloc = (fields = {}) => call('debug_memory', { mode: 'allocation-replay', profile, symbolize: true, ...fields });
  const baseline = await call('debug_memory', { mode: 'allocation-replay', profile });
  assert.equal(baseline.symbolization, 'unmapped');
  assert.equal((await call('debug_capabilities', {})).backends.profileSymbols.status, 'available');
  const results = await cpu();
  assert.equal(results.symbolSummary.unit, 'us');
  assert.equal(results.symbolSummary.totalWeight, 14500);
  assert.equal(results.symbolSummary.frameCoverage.resolved.selfWeight, 11500);
  assert.equal(results.symbolSummary.frameCoverage.unmapped.selfWeight, 3000);
  assert.equal(results.coverageStatus, 'partial');
  assert.equal(results.rows.reduce((sum, row) => sum + row.selfWeight, 0), 14500);
  assert.equal(results.rows.reduce((sum, row) => sum + row.selfSamples, 0), 10);
  const inner = results.rows.find(row => row.anchor?.path === 'one.ts');
  assert.deepEqual([inner.selfWeight, inner.inclusiveWeight, inner.selfSamples, inner.inclusiveSamples], [6500, 14500, 4, 10]);
  assert.deepEqual(inner.frames.map(row => row.inclusiveWeight), [6500, 14500]);
  assert.notEqual(results.rows.find(row => row.anchor?.path === 'two.ts').id, inner.id);
  const frameRows = await cpu('cpu.topFunctions', {}, { symbolView: 'frames' });
  assert.equal(frameRows.rows.length, 4);
  const stacks = await cpu('cpu.callStacks');
  assert.equal(stacks.rows.reduce((sum, row) => sum + row.selfWeight, 0), 14500);
  assert.ok(inner.stackRefs.includes(stacks.rows[0].id));
  const page = await cpu('cpu.topFunctions', { limit: 1 });
  assert.equal((await cpu('cpu.topFunctions', { limit: 1, cursor: page.nextCursor })).rows[0].id, results.rows[1].id);
  assert.equal((await cpu('cpu.topFunctions', {}, { topK: 1 })).symbolSummary.selection.omitted, 2);
  assert.deepEqual(await cpu(), results);
  const staticResult = await call('debug_query', { runId, queryId: 'static.hotPaths', parameters: { symbolize: true } });
  assert.ok(staticResult.staticSummary.correlatedCandidates > 0, JSON.stringify(staticResult.staticSummary));
  assert.deepEqual(staticResult.rows[0].sourceAnchor, inner.anchor);
  const implicit = await call('debug_query', { runId, queryId: 'static.hotPaths' });
  assert.deepEqual(implicit.rows, staticResult.rows);
  assert.ok(implicit.rows.every(row => row.sourceAnchor.buildId === binding.pin.buildId));
  const sampled = await alloc();
  assert.equal(sampled.symbolSummary.unit, 'bytes');
  assert.equal(sampled.symbolSummary.totalWeight, 29000);
  assert.equal(sampled.rows.find(row => row.id === inner.id).inclusiveWeight, 29000);
  assert.equal(sampled.rows.reduce((sum, row) => sum + row.selfWeight, 0), 29000);
  assert.equal((await alloc({ symbolView: 'stacks' })).rows[0].path[0].groupRef, sampled.rows[0].id);
  const allocationPage = await alloc({ limit: 1 });
  assert.equal((await alloc({ limit: 1, cursor: allocationPage.nextCursor })).rows[0].id, sampled.rows[1].id);
  await rm(join(root, mapPath));
  assert.equal((await cpu()).symbolSummary.frameCoverage.unmapped.selfWeight, 14500);
  assert.equal((await alloc()).symbolSummary.frameCoverage.unmapped.selfWeight, 29000);
  const missingMap = await call('debug_query', { runId, queryId: 'static.hotPaths' });
  assert.deepEqual(missingMap.rows, []);
  assert.ok(missingMap.staticSummary.excludedFrames.CHECKED_LOCATION_UNMAPPED);
});
