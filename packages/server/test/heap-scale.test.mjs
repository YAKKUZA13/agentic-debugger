import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { inspectHeap } from '../src/heap-analyzer.mjs';
import { heapAggregateLimits, heapAggregateMethod as method, memoryAnalysisByteLimit, memorySnapshotLimit } from '../src/memory-contract.mjs';
import { ArtifactStore } from '../src/storage/store.mjs';

const cli = fileURLToPath(new URL('../dist/cli.mjs', import.meta.url));
const runner = fileURLToPath(new URL('../dist/skills/run.mjs', import.meta.url));
const analyzer = fileURLToPath(new URL('../dist/heap-aggregate-worker.mjs', import.meta.url));
const sha = value => createHash('sha256').update(value).digest('hex');
const secret = 'private-heap-canary/file.js?payload=secret';
const namespace = randomUUID();

function fixture(entries, { targetBytes = 0, bulkNodes = 0, edgeCount = 0 } = {}) {
  const strings = ['', 'root', 'element', secret, ...new Set(entries.map(([name]) => name))];
  const index = new Map(strings.map((name, i) => [name, i]));
  const nodes = [1, 1, 1, 0, edgeCount, 0, 0];
  for (const [name, id, size] of entries) nodes.push(0, index.get(name), id, size, 0, 0, 0);
  for (let i = 0; i < bulkNodes; i++) nodes.push(0, 3, 10001 + i * 2, 8, 0, 0, 0);
  const edges = Array.from({ length: edgeCount * 3 }, (_, i) => [0, 2, 7][i % 3]);
  const snapshot = { meta: {
    node_fields: ['type', 'name', 'id', 'self_size', 'edge_count', 'trace_node_id', 'detachedness'],
    node_types: [['object', 'synthetic'], 'string', 'number', 'number', 'number', 'number', 'number'],
    edge_fields: ['type', 'name_or_index', 'to_node'], edge_types: [['property'], 'string_or_number', 'node'],
  }, node_count: nodes.length / 7, edge_count: edgeCount };
  const initial = JSON.stringify({ snapshot, nodes, edges, strings });
  // Fill the V8 string table with unused strings while giving every string a bounded length.
  const pad = [];
  for (let remaining = targetBytes - initial.length; remaining >= 3;) {
    const length = Math.min(60_000, remaining - 3);
    pad.push('p'.repeat(length));
    remaining -= length + 3;
  }
  return pad.length ? initial.slice(0, -2) + ',' + pad.map(value => JSON.stringify(value)).join(',') + ']}' : initial;
}

async function setup(t, options) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'heap-scale-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, store: await ArtifactStore.open(root, options) };
}

async function save(store, snapshots, { captureNamespace = namespace, final = 'complete' } = {}) {
  const capture = await store.beginMemoryCapture({ mode: snapshots.length === 1 ? 'snapshot' : 'three-snapshots' });
  for (const [index, raw] of snapshots.entries()) {
    const stage = `S${index}`;
    await writeFile(capture.paths[stage], raw);
    await capture.paths.checkpoint({ stage, kind: 'heap-snapshot', bytes: Buffer.byteLength(raw), sha256: sha(raw),
      namespace: captureNamespace, gcPolicy: 'snapshot-collection', scope: { isolateId: 'isolate', targetId: 'main', documentId: 'document' } });
  }
  await capture.finish(final, final === 'partial' ? 'CANCELLED' : undefined);
  return capture.id;
}

async function mcp(root, large, run, extraArgs = []) {
  const client = new Client({ name: 'heap-scale-test', version: '1' });
  const transport = new StdioClientTransport({ command: process.execPath, stderr: 'ignore',
    args: [cli, '--store-dir', root, '--read-only', ...(large ? ['--large-heap-analysis'] : []), ...extraArgs] });
  try {
    await client.connect(transport);
    await run(async (args, options, name = 'debug_memory') => {
      const result = await client.callTool({ name, arguments: args }, options);
      assert(Buffer.byteLength(JSON.stringify(result)) <= 32 * 1024);
      return result.structuredContent.error ?? result.structuredContent;
    }, client, transport.pid);
  } finally { await client.close(); }
}

async function proc(path) {
  try { return await readFile(path, 'utf8'); }
  catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ESRCH') return '';
    throw error;
  }
}

async function children(pid) {
  return (await proc(`/proc/${pid}/task/${pid}/children`)).trim().split(/\s+/).filter(Boolean).map(Number);
}

async function waitForChild(pid) {
  for (let attempt = 0; attempt < 500; attempt++) {
    const [child] = await children(pid);
    // The forked process appears in /proc before exec finishes setting up the analyzer.
    if (child && (await proc(`/proc/${child}/cmdline`)).split('\0').includes(analyzer)) return child;
    await delay(10);
  }
  assert.fail('The server did not start an analyzer process');
}

async function sampleRss(pid, peaks, done) {
  const highWater = async processId => Number((await proc(`/proc/${processId}/status`)).match(/^VmHWM:\s+(\d+)/m)?.[1] ?? 0);
  while (!done()) {
    peaks.server = Math.max(peaks.server, await highWater(pid));
    for (const child of await children(pid)) peaks.analyzer = Math.max(peaks.analyzer, await highWater(child));
    await delay(15);
  }
}

test('aggregate MCP pages reconstruct class deltas and scope cursors and references to validated stages', async t => {
  const { root, store } = await setup(t);
  const rows = Array.from({ length: 44 }, (_, i) => [`private-Class-${i}`, i * 2 + 5, i + 1]);
  const artifactId = await save(store, [fixture([]), fixture([...rows, [secret, 105, 250]]),
    fixture([rows[0], [secret, 105, 250]])]);
  const other = await save(store, [fixture([...rows, [secret, 105, 250]])], { captureNamespace: randomUUID() });
  await store.close();

  const baseline = { artifactId, stage: 'S0' };
  const current = { artifactId, stage: 'S1' };
  const cleanup = { artifactId, stage: 'S2' };
  await mcp(root, false, async call => {
    const query = { mode: 'compare', method, baseline, current, limit: 7 };
    const seen = new Set();
    let cursor;
    do {
      const result = await call({ ...query, cursor });
      assert.equal(result.total, 45);
      assert.equal(result.totalKnown, true);
      assert.equal(result.comparison, 'aggregate-only');
      assert(!JSON.stringify(result).includes('private-'));
      for (const row of result.items) {
        assert.equal(row.countDelta, 1);
        assert(!seen.has(row.currentClassRef));
        seen.add(row.currentClassRef);
      }
      if (!cursor) {
        assert.equal(result.items[0].sizeDelta, 250);
        const instances = await call({ mode: 'instances', method, snapshot: current, classRef: result.items[0].currentClassRef });
        assert.equal(instances.items[0].id, 105);
        const { id: nodeId, nodeRef } = instances.items[0];
        assert.equal((await call({ mode: 'node', snapshot: current, nodeId, nodeRef })).node.selfSize, 250);
        assert.equal((await call({ mode: 'node', snapshot: cleanup, nodeId, nodeRef })).code, 'ARTIFACT_NOT_FOUND');
        assert.equal((await call({ mode: 'instances', method, snapshot: cleanup, classRef: result.items[0].currentClassRef })).code,
          'ARTIFACT_NOT_FOUND');
        assert.equal((await call({ ...query, limit: 6, cursor: result.nextCursor })).code, 'INVALID_ARGUMENT');
        assert.equal((await call({ ...query, cursor: result.nextCursor.replace(/^1/, '2') })).code, 'INVALID_ARGUMENT');
      }
      cursor = result.nextCursor;
    } while (cursor);
    assert.equal(seen.size, 45);

    const survivors = { mode: 'survivors', method, baseline: current, current: cleanup, matchClass: secret };
    const retained = await call(survivors);
    assert.deepEqual(retained.items.map(item => item.id), [105]);
    assert(!JSON.stringify(retained).includes(secret));
    assert.equal((await call({ ...survivors, current: { artifactId: other } })).reason, 'heap-namespace-mismatch');
  });
});

test('scoped heap resolution pages references and discloses only owner-approved names', async t => {
  const { root, store } = await setup(t);
  const raw = JSON.parse(fixture([['UndoStore', 5, 250], ['TokenCanary', 7, 42], [secret, 9, 20]], { edgeCount: 22 }));
  raw.strings.push('past', 'SensitiveFieldCanary');
  raw.edges[1] = raw.strings.indexOf('past');
  raw.edges[4] = raw.strings.indexOf('SensitiveFieldCanary');
  const snapshotBytes = JSON.stringify(raw);
  const artifactId = await save(store, [fixture([]), snapshotBytes, snapshotBytes]);
  const other = await save(store, [snapshotBytes], { captureNamespace: randomUUID() });
  await store.close();

  const snapshot = { artifactId, stage: 'S1' };
  const search = { mode: 'search', snapshot, category: 'object', limit: 1 };
  let classQuery;
  let nodeQuery;
  await mcp(root, false, async call => {
    const first = await call(search);
    assert.equal(first.status, 'resolved');
    assert.equal(first.total, 3);
    const second = await call({ ...search, cursor: first.nextCursor });
    assert.deepEqual(await call({ ...search, cursor: first.nextCursor }), second);
    assert.equal(second.items[0].selfSize, 42);
    assert.equal((await call({ ...search, category: 'synthetic', cursor: first.nextCursor })).code, 'INVALID_ARGUMENT');
    assert.equal((await call({ ...search, snapshot: { ...snapshot, stage: 'S2' }, cursor: first.nextCursor })).code, 'INVALID_ARGUMENT');
    const compare = await call({ mode: 'compare', method, baseline: { artifactId }, current: snapshot });
    classQuery = { mode: 'resolve', snapshot, referenceKind: 'class', classRef: compare.items[0].currentClassRef };
    assert.equal(classQuery.classRef, first.items[0].classRef);
    const resolved = await call(classQuery);
    assert.equal(resolved.class.alias, first.items[0].alias);
    assert.equal(resolved.class.count, 1);
    assert.equal(resolved.namespace, namespace);
    assert.equal((await call({ ...search, classRef: classQuery.classRef })).total, 1);
    const instances = await call({ mode: 'instances', method, snapshot, classRef: classQuery.classRef });
    nodeQuery = { mode: 'resolve', snapshot, referenceKind: 'node', nodeRef: instances.items[0].nodeRef, limit: 1 };
    const node = await call(nodeQuery);
    assert.equal(node.node.selfSize, 250);
    assert.equal(node.total, 22);
    assert.equal(node.items[0].toRef, nodeQuery.nodeRef);
    assert.equal(node.retainingPath.status, 'resolved');
    const next = await call({ ...nodeQuery, cursor: node.nextCursor });
    assert.deepEqual(await call({ ...nodeQuery, cursor: node.nextCursor }), next);
    const rootNode = await call({ ...nodeQuery, nodeRef: node.items[0].fromRef });
    assert.equal(rootNode.node.category, 'synthetic');
    for (const result of [first, second, resolved, node, next, rootNode]) {
      for (const canary of ['UndoStore', 'TokenCanary', secret, 'past', 'SensitiveFieldCanary']) {
        assert(!JSON.stringify(result).includes(canary));
      }
    }
    for (const result of [
      await call({ ...classQuery, snapshot: { ...snapshot, stage: 'S2' } }),
      await call({ ...nodeQuery, snapshot: { artifactId: other } }),
      await call({ ...nodeQuery, nodeRef: 'node-' + '0'.repeat(32) }),
      await call({ ...classQuery, classRef: 'class-' + '0'.repeat(32) }),
    ]) {
      assert.equal(result.status, 'unenriched');
      assert.equal(result.reason, 'reference-outside-snapshot');
      assert.deepEqual(result.items, []);
    }
    assert.equal((await call({ ...nodeQuery, snapshot: { artifactId: other, stage: 'S1' } })).reason, 'snapshot-unavailable');
    assert.equal((await call({ ...nodeQuery, detail: 'owner' })).reason, 'owner-detail-denied');
  });
  await mcp(root, false, async call => {
    assert.equal((await call(classQuery)).class.name, undefined);
    assert.equal((await call({ ...classQuery, detail: 'owner' })).class.name, 'UndoStore');
    const result = await call({ ...nodeQuery, detail: 'owner' });
    assert.equal(result.items[0].name, 'past');
    assert.equal(result.node.name, 'UndoStore');
    const next = await call({ ...nodeQuery, detail: 'owner', cursor: result.nextCursor });
    assert(!JSON.stringify(next).includes('SensitiveFieldCanary'));
    assert.equal((await call({ ...nodeQuery, detail: 'owner', snapshot: { ...snapshot, stage: 'S2' } })).reason, 'owner-detail-denied');
    const unapproved = await call({ ...search, detail: 'owner', page: 1 });
    assert.equal(unapproved.enrichment.reason, 'name-not-approved');
    assert(!JSON.stringify(unapproved).includes('TokenCanary'));
  }, ['--allow-heap-name', `${artifactId}:S1:class:UndoStore`, '--allow-heap-name', `${artifactId}:S1:edge:past`]);
});

test('owner opt-in analyzes a large V8-format triple repeatedly through public MCP and the packaged workflow', async t => {
  const { root, store } = await setup(t);
  const rows = [['Anchor', 3, 85]];
  const sizes = [memoryAnalysisByteLimit, 57_330_000, memorySnapshotLimit];
  const artifactId = await save(store, sizes.map((targetBytes, index) => fixture(
    index === 1 ? [...rows, ['Transient', 5, 65]] : rows, { targetBytes, bulkNodes: 417_015, edgeCount: 400_000 },
  )));
  await store.close();
  const refs = sizes.map((_, index) => ({ artifactId, stage: `S${index}` }));
  const query = { mode: 'compare', method, baseline: refs[0], current: refs[1] };
  await mcp(root, false, async call => {
    const result = await call(query);
    assert.equal(result.reason, 'analysis-raw-bytes');
    assert.equal(result.rawLimit, memoryAnalysisByteLimit);
    const read = await call({ mode: 'read', artifactId });
    assert.equal(read.stages[0].analysisEligibility[method].status, 'candidate');
    assert.equal(read.stages[1].analysisEligibility[method].status, 'analysis-unavailable');
  });
  const timings = [];
  const peakRssKiB = { server: 0, analyzer: 0 };
  await mcp(root, true, async (call, client, pid) => {
    assert((await client.listTools()).tools.some(tool => tool.name === 'debug_memory'));
    await client.listResources();
    const read = await call({ mode: 'read', artifactId });
    assert.deepEqual(read.stages.map(stage => stage.bytes), sizes);
    assert.equal(read.stages[2].analysisEligibility[method].status, 'candidate');
    assert.equal((await call({ ...query, method: 'devtools' })).reason, 'analysis-raw-bytes');
    const capabilities = await call({}, undefined, 'debug_capabilities');
    assert.equal(capabilities.backends.cdpMemory.heap.analysisSupportedRawLimit, memorySnapshotLimit);

    for (const [left, right, delta] of [[0, 1, 65], [1, 2, -65], [0, 2, 0]]) {
      let canonical;
      for (let repeat = 0; repeat < 3; repeat++) {
        const start = performance.now();
        const pending = call({ ...query, baseline: refs[left], current: refs[right] });
        let done = false;
        const sampling = process.platform === 'linux' ? sampleRss(pid, peakRssKiB, () => done) : undefined;
        const value = await pending.finally(() => { done = true; });
        timings.push([left, right, Math.round(performance.now() - start)]);
        await sampling;
        assert.equal(value.baselineTotals.edgeCount, 400_000);
        assert.equal(value.currentTotals.objectCount, 417_017 + Number(right === 1));
        assert.equal(value.items[0]?.sizeDelta ?? 0, delta);
        if (canonical) assert.deepEqual(value, canonical);
        canonical = value;
      }
    }
    if (process.platform === 'linux') {
      const crashed = call(query);
      process.kill(await waitForChild(pid), 'SIGKILL');
      const failure = await crashed;
      assert.equal(failure.code, 'CAPTURE_FAILED');
      assert.equal(failure.reason, 'analysis-process');
      assert.deepEqual(await children(pid), []);

      const stalled = call(query);
      process.kill(await waitForChild(pid), 'SIGSTOP');
      const timeout = await stalled;
      assert.equal(timeout.code, 'TIMEOUT');
      assert.equal(timeout.reason, 'analysis-deadline');
      assert.deepEqual(await children(pid), []);

      const controller = new AbortController();
      const cancelled = call(query, { signal: controller.signal });
      // Attach rejection handling before cancelling the MCP request.
      const rejection = assert.rejects(cancelled);
      await waitForChild(pid);
      controller.abort();
      await rejection;
      for (let attempt = 0; attempt < 100 && (await children(pid)).length; attempt++) await delay(10);
      assert.deepEqual(await children(pid), []);
      for (let attempt = 0; attempt < 100; attempt++) {
        const recovered = await call(query);
        if (recovered.code === 'BUSY') {
          await delay(10);
          continue;
        }
        assert.equal(recovered.items[0].sizeDelta, 65);
        return;
      }
      assert.fail('Cancelled query did not release its execution slot');
    }
  });
  t.diagnostic(JSON.stringify({ sizes, timings, peakRssKiB, diskRawBytes: sizes.reduce((a, b) => a + b, 0) }));

  const input = join(root, 'workflow-input.json');
  await writeFile(input, JSON.stringify({ artifactId }));
  const args = [runner, 'memory-three-snapshots', '--input', input, '--store', root, '--read-only'];
  const { stdout } = await promisify(execFile)(process.execPath, [...args, '--large-heap-analysis']);
  assert.equal(JSON.parse(stdout).comparisons.length, 3);
  assert.equal(JSON.parse(stdout).status, 'complete');
  await assert.rejects(promisify(execFile)(process.execPath, args), error => {
    const result = JSON.parse(error.stdout);
    return error.code === 1 && result.status === 'partial' && result.artifactId === artifactId &&
      result.comparisons.length === 3 && result.comparisons.every(item => item.nextStep && item.reason === 'analysis-raw-bytes');
  });
});

test('analysis boundaries reject malformed, oversized rows, hash edits and symlink substitutions', async t => {
  const { root, store } = await setup(t);
  const malformed = await save(store, ['{"snapshot":{},"nodes":[],"edges":[],"strings":[]}']);
  const huge = await save(store, [fixture([['s'.repeat(65_537), 3, 8]])]);
  const tooManyNodes = await save(store, [fixture([], { bulkNodes: 600_000 })]);
  const tooManyEdges = await save(store, [fixture([['Valid', 3, 8]], { edgeCount: 3_000_001 })]);
  const valid = await save(store, [fixture([['Valid', 3, 8]])], { final: 'partial' });
  const snapshot = { artifactId: valid, stage: 'S0' };
  const file = await store.getMemorySnapshot(snapshot);
  const query = { mode: 'classes', method, snapshot, limit: 4, page: 0 };
  await store.close();
  await mcp(root, false, async call => {
    assert.equal((await call({ ...query, snapshot: { artifactId: malformed } })).code, 'UNSAFE_ARTIFACT');
    assert.equal((await call({ ...query, snapshot: { artifactId: huge } })).reason, 'string-length');
    assert.equal((await call({ ...query, snapshot: { artifactId: tooManyNodes } })).reason, 'node-count');
    assert.equal((await call({ ...query, snapshot: { artifactId: tooManyEdges } })).reason, 'edge-count');
    assert.equal((await call({ mode: 'read', artifactId: valid })).status, 'partial');
    assert.equal((await call(query)).total, 2);
    const original = await readFile(file.path);
    await writeFile(file.path, Buffer.alloc(original.length, 0x20));
    assert.equal((await call(query)).code, 'UNSAFE_ARTIFACT');
    await t.test('rejects a matching heap through a file symlink', async t => {
      const target = join(root, 'replacement.heapsnapshot');
      await writeFile(target, original);
      await rm(file.path);
      try {
        await symlink(target, file.path);
      } catch (error) {
        if (process.platform !== 'win32' || error.code !== 'EPERM') throw error;
        t.skip('Windows denied creation of a file symlink');
        return;
      }
      assert.equal((await call(query)).code, 'UNSAFE_ARTIFACT');
      assert.deepEqual(await readFile(target), original);
    });
  });
});

test('opt-in aggregate analysis handles bounded long strings in Chrome snapshots', async t => {
  const { root, store } = await setup(t);
  const longName = 'x'.repeat(522_098);
  const valid = await save(store, [fixture([[longName, 3, 10]])]);
  const perString = 'x'.repeat(heapAggregateLimits.maxOptInStringLength + 1);
  const oversized = await save(store, [fixture([[perString, 3, 10]])]);
  const budget = Array.from({ length: 5 }, (_, i) => [`${i}${perString.slice(2)}`, i * 2 + 3, 10]);
  const tooMuch = await save(store, [fixture(budget)]);
  await store.close();
  await mcp(root, true, async call => {
    const classes = snapshot => call({ mode: 'classes', method, snapshot: { artifactId: snapshot }, limit: 4 });
    const accepted = await classes(valid);
    assert.equal(accepted.total, 2);
    assert.doesNotMatch(JSON.stringify(accepted), /x{20}/);
    assert.equal((await classes(oversized)).reason, 'string-length');
    assert.equal((await classes(tooMuch)).reason, 'long-string-budget');
  });
});

test('cancelled analysis is recoverable and the store enforces the per-stage quota', async t => {
  const { root, store } = await setup(t, { quotaBytes: 12 * 1024 * 1024 });
  try {
    await assert.rejects(store.beginMemoryCapture({ mode: 'three-snapshots' }).then(async capture => {
      // The quota may allow a small capture, but a completed stage must still respect its reservation.
      const raw = ' '.repeat(capture.paths.snapshotBytes + 1);
      await writeFile(capture.paths.S0, raw);
      try {
        await capture.paths.checkpoint({ stage: 'S0', kind: 'heap-snapshot', bytes: raw.length, sha256: sha(raw) });
      } finally { await capture.finish('partial', 'LIMIT_EXCEEDED'); }
    }), { code: 'LIMIT_EXCEEDED' });
    const artifactId = await save(store, [fixture([['Valid', 3, 8]])]);
    const query = { mode: 'classes', method, snapshot: { artifactId, stage: 'S0' }, page: 0, limit: 4 };
    const controller = new AbortController();
    const pending = inspectHeap(root, store, query, undefined, { signal: controller.signal });
    controller.abort();
    await assert.rejects(pending, { name: 'AbortError' });
    assert.equal((await inspectHeap(root, store, query)).total, 2);
  } finally { await store.close(); }
});

test('browserless DevTools resolves closure and cache paths on a locally generated V8 graph', async t => {
  const { root, store } = await setup(t);
  const localPaths = ['before', 'loaded', 'cleaned'].map(name => join(root, name + '.heapsnapshot'));
  const source = `
    const { writeHeapSnapshot } = require('node:v8');
    class ListenerTarget {}
    class IntentionalCache {}
    globalThis.fixtureCache = [new IntentionalCache()];
    writeHeapSnapshot(process.argv[1]);
    globalThis.fixtureListener = (() => {
      const fixtureCapturedTarget = new ListenerTarget();
      return () => fixtureCapturedTarget;
    })();
    writeHeapSnapshot(process.argv[2]);
    delete globalThis.fixtureListener;
    writeHeapSnapshot(process.argv[3]);
  `;
  // The graph oracle is the program above. The fixture has no browser DOM.
  await promisify(execFile)(process.execPath, ['-e', source, ...localPaths]);
  const artifactId = await save(store, await Promise.all(localPaths.map(path => readFile(path))));
  await store.close();
  const baseline = { artifactId, stage: 'S0' };
  const current = { artifactId, stage: 'S1' };
  const cleanup = { artifactId, stage: 'S2' };
  await mcp(root, false, async call => {
    const classes = await call({ mode: 'classes', method, snapshot: current, matchClass: 'ListenerTarget' });
    assert(classes.items?.length, JSON.stringify(classes));
    const instanceSets = [];
    for (const row of classes.items) {
      instanceSets.push(await call({ mode: 'instances', method, snapshot: current, classRef: row.classRef }));
    }
    const ids = instanceSets.flatMap(value => value.items.map(item => item.id));
    const removed = await call({ mode: 'compare', method, baseline: current, current: cleanup, matchClass: 'ListenerTarget' });
    assert(removed.items.some(item => item.countDelta === -1));
    const cache = await call({ mode: 'survivors', method, baseline, current: cleanup, matchClass: 'IntentionalCache' });
    assert.equal(cache.total, 1);
    // Find a retaining path with the oracle's closure binding, excluding the similarly named code and string nodes.
    let confirmed;
    for (const nodeId of ids) {
      const path = await call({ mode: 'retainers', snapshot: current, nodeId, matchEdge: 'fixtureCapturedTarget', maxNodes: 48 });
      if (path.items?.some(row => row.matched) || path.immediate?.some(row => row.matched)) {
        const dominators = await call({ mode: 'dominators', snapshot: current, nodeId });
        assert(dominators.items?.length, JSON.stringify(dominators));
        confirmed = path;
        break;
      }
    }
    assert(confirmed, 'The fixture closure binding should appear in the retaining graph');
    assert(!JSON.stringify(confirmed).includes('fixtureCapturedTarget'));
    for (const nodeRef of [confirmed.nodeRef, confirmed.items[0].nodeRef,
      confirmed.immediate[0].nodeRef, confirmed.dominators[0].nodeRef]) {
      assert.equal((await call({ mode: 'resolve', snapshot: current, referenceKind: 'node', nodeRef })).status, 'resolved');
    }
    const legacy = await call({ mode: 'classes', snapshot: current, matchClass: 'ListenerTarget' });
    assert(legacy.items.length);
    const legacyClass = await call({ mode: 'resolve', snapshot: current, referenceKind: 'class',
      classRef: legacy.items[0].scopedClassRef });
    assert.equal(legacyClass.reason, 'ambiguous-class-category');
    const matches = await call({ mode: 'search', snapshot: current, category: 'object',
      classRef: legacy.items[0].scopedClassRef });
    assert.equal(matches.total, 1);
    assert.equal((await call({ mode: 'resolve', snapshot: current, referenceKind: 'class',
      classRef: matches.items[0].classRef })).class.category, 'object');
  });
});
