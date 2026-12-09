import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { collectMainMemory, summarizeAllocation } from '../src/memory-capture.mjs';
import { ArtifactStore } from '../src/storage/store.mjs';
import { DiagnosticService } from '../dist/service.mjs';
import { publicMemory } from '../src/heap-analyzer.mjs';

function node(id, children = []) {
  return { id, children, callFrame: { scriptId: 'private-id', functionName: 'secret-function', url: 'https://private.invalid/?key=sentinel',
    lineNumber: 1, columnNumber: 2 } };
}

test('allocation estimator sums only the returned sample weights and omits raw locations', () => {
  const payload = { head: node(1, [node(2)]), samples: [{ nodeId: 1, size: 32 }, { nodeId: 2, size: 96 }] };
  const result = summarizeAllocation(payload, 'minor-and-major', 32768, 42);
  assert.equal(result.samples, 2);
  assert.equal(result.sampledBytes, 128);
  assert.equal(result.sites[0].samples, 2);
  assert(!JSON.stringify(result).includes('sentinel'));
  payload.samples[0].nodeId = 999;
  assert.throws(() => summarizeAllocation(payload, 'live-only', 32768, 42), { code: 'CAPTURE_FAILED' });
});

async function temp(t) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'ad16-test-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  return root;
}

test('memory stage checkpoint remains immutable through partial finalization and detects edited payloads', async t => {
  const root = await temp(t);
  const store = await ArtifactStore.open(root);
  try {
    const capture = await store.beginMemoryCapture({ mode: 'snapshot' });
    const raw = Buffer.from('{"snapshot":{},"nodes":[],"edges":[],"strings":[]}');
    await writeFile(capture.paths.S0, raw);
    await capture.paths.checkpoint({ stage: 'S0', kind: 'heap-snapshot', bytes: raw.length,
      sha256: createHash('sha256').update(raw).digest('hex'),
      namespace: 'b6d36740-baaa-445a-8ae6-8ca19f693d71', scope: { isolateId: 'I', targetId: 'T', documentId: 'private-doc' } });
    await capture.finish('partial', 'CANCELLED');
    const record = await store.getMemoryArtifact(capture.id);
    assert.equal(record.status, 'partial');
    assert(!JSON.stringify(publicMemory(record)).includes('private-doc'));
    const snapshot = await store.getMemorySnapshot({ artifactId: capture.id, stage: 'S0' });
    await writeFile(snapshot.path, 'changed');
    await assert.rejects(store.getMemorySnapshot({ artifactId: capture.id, stage: 'S0' }), { code: 'UNSAFE_ARTIFACT' });
    await assert.rejects(store.getMemoryArtifact('../outside'), { code: 'INVALID_ARGUMENT' });
  } finally { await store.close(); }
});

for (const mode of ['overflow', 'cancel']) {
  test(`in-flight heap snapshot ${mode} closes the browser and removes the event consumer`, async t => {
    const root = await temp(t);
    const cdp = new EventEmitter();
    const controller = new AbortController();
    let closed = 0;
    let committed = 0;
    const send = async name => {
      if (name === 'Runtime.getIsolateId') return { id: 'isolate' };
      if (name === 'HeapProfiler.takeHeapSnapshot') {
        if (mode === 'cancel') controller.abort();
        else cdp.emit('HeapProfiler.addHeapSnapshotChunk', { chunk: 'x'.repeat(65) });
        return new Promise(() => {});
      }
      return {};
    };
    await assert.rejects(collectMainMemory({ args: { mode: 'snapshot', gc: 'snapshot-default' }, signal: controller.signal,
      cdp, send, close: async () => { closed++; }, document: async () => ({ documentId: 'document-test', navigationEpoch: 0 }),
      sessionTarget: 'target-test', paths: { S0: join(root, '.stage-S0'), snapshotBytes: 64,
        checkpoint: () => { committed++; } }, phase: () => {},
    }), { code: mode === 'cancel' ? 'CANCELLED' : 'LIMIT_EXCEEDED' });
    assert.equal(closed, 1);
    assert.equal(committed, 0);
    assert.equal(cdp.listenerCount('HeapProfiler.addHeapSnapshotChunk'), 0);
  });
}

test('completed memory transport with malformed heap shape cannot commit a checkpoint', async t => {
  const root = await temp(t);
  const cdp = new EventEmitter();
  let disabled = false;
  const collect = collectMainMemory({ args: { mode: 'snapshot', gc: 'snapshot-default' }, signal: AbortSignal.timeout(2000), cdp,
    send: async name => {
      if (name === 'Runtime.getIsolateId') return { id: 'isolate' };
      if (name === 'HeapProfiler.disable') disabled = true;
      if (name === 'HeapProfiler.takeHeapSnapshot') cdp.emit('HeapProfiler.addHeapSnapshotChunk', {
        chunk: '{"snapshot":{},"nodes":false,"edges":[],"strings":[]}',
      });
      return {};
    }, close: async () => assert.fail('Completed native operation should release the domain'),
    document: async () => ({ documentId: 'document-test', navigationEpoch: 0 }), sessionTarget: 'target-test',
    paths: { S0: join(root, '.stage-S0'), snapshotBytes: 512, checkpoint: () => assert.fail('Malformed heap stage was committed') },
    phase: () => {},
  });
  await assert.rejects(collect, { code: 'UNSAFE_ARTIFACT' });
  assert.equal(disabled, true);
  assert.equal(cdp.listenerCount('HeapProfiler.addHeapSnapshotChunk'), 0);
});

const allocationArgs = { mode: 'sampling', inclusion: 'minor-and-major', samplingInterval: 32768,
  scenario: { measurement: { maxCaptureMs: 1000 } } };
const sampleProfile = () => ({ head: node(1), samples: [{ nodeId: 1, size: 32768 }] });

function allocationFixture(root, { args = allocationArgs, signal = new AbortController().signal, handlers = {} } = {}) {
  const commands = [];
  let closed = false;
  const collect = (overrides = {}) => collectMainMemory({
    args, signal, cdp: new EventEmitter(), phase: () => {}, prepare: async () => {},
    perform: async () => ({ passed: true }),
    close: async () => { closed = true; },
    document: async () => ({ documentId: 'private-doc', navigationEpoch: 0 }),
    sessionTarget: 'private-target',
    send: async (method, params) => {
      commands.push({ method, params });
      if (handlers[method]) return handlers[method]();
      if (method === 'Runtime.getIsolateId') return { id: 'private-isolate' };
      if (method === 'HeapProfiler.stopSampling') return { profile: sampleProfile() };
      return {};
    },
    paths: { S0: join(root, 'profile.json'), sampleBytes: 8192, checkpoint: async () => {} },
    ...overrides,
  });
  return { collect, commands, isClosed: () => closed };
}

test('allocation admission rejects estimated over-budget capture before any native work', async t => {
  const root = await temp(t);
  const fixture = allocationFixture(root, { args: { ...allocationArgs, budget: {
    maxProfileBytes: 8192, estimatedAllocationBytesPerSecond: 100_000_000,
  } } });
  await assert.rejects(fixture.collect(), error => {
    assert.equal(error.allocationFailure.stage, 'preflight');
    assert.equal(error.allocationFailure.reason, 'estimated-profile-bytes-limit');
    assert.equal(error.allocationFailure.limit, 8192);
    assert(error.allocationFailure.observed > 8192);
    assert.deepEqual(error.allocationFailure.artifactRefs, []);
    return true;
  });
  assert.deepEqual(fixture.commands, []);
});

const invalidProfiles = [
  ['malformed-profile', undefined, 'CAPTURE_FAILED'],
  ['missing-samples', { head: node(1) }, 'CAPTURE_FAILED'],
  ['unknown-sample-node', { head: node(1), samples: [{ nodeId: 2, size: 1 }] }, 'CAPTURE_FAILED'],
  ['node-limit', { head: node(1, Array(40_000).fill(null)), samples: [] }, 'LIMIT_EXCEEDED'],
  ['sample-limit', { head: node(1), samples: Array(100_001).fill(null) }, 'LIMIT_EXCEEDED'],
  ['profile-bytes-limit', { head: { ...node(1), callFrame: { ...node(1).callFrame, url: 'x'.repeat(8192) } }, samples: [] }, 'LIMIT_EXCEEDED'],
];

test('allocation validation distinguishes malformed, missing, scope and limit failures and releases the domain', async t => {
  const root = await temp(t);
  for (const [reason, profile, code] of invalidProfiles) {
    const fixture = allocationFixture(root, { handlers: { 'HeapProfiler.stopSampling': () => ({ profile }) } });
    await assert.rejects(fixture.collect(), error => {
      assert.equal(error.code, code);
      assert.equal(error.allocationFailure.stage, 'validate');
      assert.equal(error.allocationFailure.reason, reason);
      assert.deepEqual(error.allocationFailure.artifactRefs, []);
      return true;
    });
    assert.equal(fixture.commands.at(-1).method, 'HeapProfiler.disable');
    assert.equal(fixture.isClosed(), false);
  }
  let calls = 0;
  const mismatch = allocationFixture(root, { handlers: { 'Runtime.getIsolateId': () => ({ id: String(calls++) }) } });
  await assert.rejects(mismatch.collect(), error => error.code === 'STALE_PAGE' && error.allocationFailure.reason === 'scope-mismatch');

  const recovered = allocationFixture(root);
  assert.equal((await recovered.collect()).summary.sampledBytes, 32768);
});

test('allocation file errors and disk-space checkpoint errors carry distinct stages without replay references', async t => {
  const root = await temp(t);
  for (const [stage, code, paths] of [
    ['serialize-store', 'CAPTURE_FAILED', { S0: join(root, 'missing', 'profile.json') }],
    ['checkpoint', 'LIMIT_EXCEEDED', { S0: join(root, 'profile.json'),
      checkpoint: async () => { throw Object.assign(new Error('private disk detail'), { code: 'ENOSPC' }); } }],
  ]) {
    const fixture = allocationFixture(root);
    await assert.rejects(fixture.collect({ paths: { sampleBytes: 8192, ...paths } }), error => {
      assert.equal(error.code, code);
      assert.equal(error.allocationFailure.stage, stage);
      assert.deepEqual(error.allocationFailure.artifactRefs, []);
      assert(!JSON.stringify(error).includes('private disk detail'));
      return true;
    });
    assert.equal(fixture.commands.at(-1).method, 'HeapProfiler.disable');
  }
});

test('allocation stop cancellation and deadline release the job slot for a subsequent session', { timeout: 15_000 }, async t => {
  const root = await temp(t);
  const service = await DiagnosticService.open({ storeDir: root });
  try {
    let index = 0;
    for (const code of ['CANCELLED', 'TIMEOUT']) {
      const sessionId = `session-fixture-${++index}`;
      const stop = Promise.withResolvers();
      const fixture = allocationFixture(root, { handlers: {
        'HeapProfiler.stopSampling': () => {
          stop.resolve();
          return new Promise(() => {});
        },
      } });
      service.session = { id: sessionId, connection: { isClosed: fixture.isClosed, close: async () => {},
        memory: (args, options) => fixture.collect({ args, ...options }) } };
      const job = await service.invoke('debug_memory', { ...allocationArgs, sessionId });
      await stop.promise;
      if (code === 'CANCELLED') service.jobs.cancel(job.jobId);
      // Keep the process alive while testing the production unref'd stop deadline.
      while (!service.jobs.status(job.jobId).terminal) await delay(20);
      const status = service.jobs.status(job.jobId);
      assert.equal(status.error.code, code);
      assert.equal(status.result.allocationFailure.stage, 'stop');
      assert.equal(status.result.allocationFailure.reason, code === 'TIMEOUT' ? 'deadline' : 'cancelled');
      if (code === 'TIMEOUT') assert.equal(status.result.allocationFailure.limit, 7500);
      assert.deepEqual(status.result.allocationFailure.artifactRefs, []);
      assert.equal(service.session, undefined);
      assert.equal(fixture.commands.filter(row => row.method === 'HeapProfiler.startSampling').length, 1);
      assert.equal(fixture.commands.at(-1).method, 'HeapProfiler.stopSampling');
    }

    const sessionId = 'session-fixture-recovered';
    const fixture = allocationFixture(root);
    service.session = { id: sessionId, connection: { isClosed: fixture.isClosed, close: async () => {},
      memory: (args, options) => fixture.collect({ args, ...options }) } };
    const job = await service.invoke('debug_memory', { ...allocationArgs, sessionId });
    while (!service.jobs.status(job.jobId).terminal) await delay(20);
    const status = service.jobs.status(job.jobId);
    assert.equal(status.state, 'succeeded');
    const read = await service.invoke('debug_memory', { mode: 'read', artifactId: status.result.artifactId });
    assert.equal(read.stages[0].sampling.sampledBytes, 32768);
    const start = fixture.commands.find(row => row.method === 'HeapProfiler.startSampling');
    assert.equal(start.params.includeObjectsCollectedByMajorGC, true);
    assert.equal(start.params.includeObjectsCollectedByMinorGC, true);
  } finally { await service.shutdown(); }
});

test('allocation checkpoint survives cleanup failure and replays canonically with bounded pages', async t => {
  const root = await temp(t);
  const service = await DiagnosticService.open({ storeDir: root });
  try {
    const sessionId = 'session-fixture-cleanup';
    const second = node(2);
    second.callFrame.functionName = 'a different private function';
    const fixture = allocationFixture(root, { handlers: {
      'HeapProfiler.stopSampling': () => ({ profile: { head: node(1, [second]),
        samples: [{ nodeId: 1, size: 12 }, { nodeId: 2, size: 10 }] } }),
      'HeapProfiler.disable': () => { throw new Error('private cleanup detail'); },
    } });
    service.session = { id: sessionId, connection: { isClosed: fixture.isClosed, close: async () => {},
      memory: (args, options) => fixture.collect({ args, ...options }) } };
    const job = await service.invoke('debug_memory', { ...allocationArgs, sessionId });
    while (!service.jobs.status(job.jobId).terminal) await delay(20);
    const { result } = service.jobs.status(job.jobId);
    assert.equal(result.allocationFailure.stage, 'cleanup');
    assert.equal(result.allocationFailure.retry, 'offline-replay');
    assert.equal(service.session, undefined);
    const profile = { artifactId: result.artifactId, stage: 'S0' };
    const input = { mode: 'allocation-replay', profile, page: 0, limit: 1 };
    const first = await service.invoke('debug_memory', input);
    assert.deepEqual(first, await service.invoke('debug_memory', input));
    const secondPage = await service.invoke('debug_memory', { ...input, page: first.nextPage });
    assert.equal(first.sampledBytes, 22);
    assert.equal(first.sites.length, 1);
    assert.equal(first.sites[0].sampledBytes, 12);
    assert.equal(secondPage.sites[0].sampledBytes, 10);
    assert.equal(secondPage.nextPage, undefined);
    assert.equal(first.symbolization, 'unmapped');
    assert.equal(first.source.artifactId, result.allocationFailure.artifactRefs[0]);
    assert(!JSON.stringify(first).includes('private'));
    await writeFile(join(root, 'memory', profile.artifactId, 'S0.json'), '{"changed":true}');
    await assert.rejects(service.invoke('debug_memory', input), { code: 'UNSAFE_ARTIFACT' });
  } finally { await service.shutdown(); }
});

test('read-only stdio replays a legacy allocation artifact and exposes the sampling capability', async t => {
  const root = await temp(t);
  const store = await ArtifactStore.open(root);
  let profile;
  try {
    const capture = await store.beginMemoryCapture({ mode: 'sampling' });
    const data = sampleProfile();
    data.head.callFrame.sourceMapURL = 'invalid-source-map';
    const raw = JSON.stringify(data);
    await writeFile(capture.paths.S0, raw);
    await capture.paths.checkpoint({ stage: 'S0', kind: 'allocation-profile', bytes: Buffer.byteLength(raw),
      sha256: createHash('sha256').update(raw).digest('hex'),
      scope: { isolateId: 'legacy-isolate', documentId: 'legacy-doc', targetId: 'legacy-target' },
      summary: { inclusion: 'live-only', samplingInterval: 32768, samplingMs: 42 } });
    await capture.finish('complete');
    profile = { artifactId: capture.id };
  } finally { await store.close(); }
  const client = new Client({ name: 'allocation-replay-test', version: '1' });
  const transport = new StdioClientTransport({ command: process.execPath, stderr: 'ignore',
    args: [fileURLToPath(new URL('../dist/cli.mjs', import.meta.url)), '--store-dir', root, '--read-only'] });
  try {
    await client.connect(transport);
    const capabilities = await client.callTool({ name: 'debug_capabilities', arguments: {} });
    assert.equal(capabilities.structuredContent.backends.cdpMemory.sampling.offlineReplay, true);
    assert.equal(capabilities.structuredContent.backends.cdpMemory.sampling.availability, 'unavailable');
    const replay = await client.callTool({ name: 'debug_memory', arguments: { mode: 'allocation-replay', profile } });
    assert(!replay.isError);
    assert.equal(replay.structuredContent.sampledBytes, 32768);
    assert.equal(replay.structuredContent.inclusion, 'live-only');
    assert.equal(replay.structuredContent.symbolization, 'unmapped');
    assert(!JSON.stringify(replay).includes('invalid-source-map'));
  } finally { await client.close(); }
});
