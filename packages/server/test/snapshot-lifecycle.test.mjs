import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { DiagnosticService } from '../dist/service.mjs';
import { collectMainMemory } from '../dist/memory-capture.mjs';
import { memoryActionSchema, snapshotPhases } from '../dist/memory-contract.mjs';
import { DebuggerError } from '../dist/errors.mjs';
import { semanticHash } from '../dist/evidence/index.mjs';
import { runWorkflow } from '../../../skills/workflows.mjs';

const scenario = name => ({ schemaVersion: 1, name, startUrl: 'http://127.0.0.1/',
  steps: [{ id: name, action: 'click', locator: { testId: name } }], measurement: { settleMs: 0 } });
const counter = (testId, value) => ({ kind: 'appCounter', locator: { testId }, value });
const sessionId = 'lifecycle-session';

async function fixture(t) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'snapshot-lifecycle-'));
  const service = await DiagnosticService.open({ storeDir: root });
  t.after(async () => { await service.shutdown(); await rm(root, { force: true, recursive: true }); });
  return { service, root };
}

async function terminal(service, job) {
  while (!service.jobs.status(job.jobId).terminal) await delay(10);
  return service.jobs.status(job.jobId);
}

async function capture(service, options = {}) {
  const { repeats = 10, fault, retained = false, missing = false, mutate, explicit = true } = options;
  const args = memoryActionSchema.parse({ mode: 'three-snapshots', sessionId,
    prepare: scenario('prepare'), load: scenario('load'), cleanup: scenario('cleanup'), repeats,
    gc: explicit ? 'explicit-before-each' : 'snapshot-default',
    readiness: { predicates: [counter('init', 1)], timeoutMs: missing ? 100 : 1500, stableMs: 40 },
    postCleanup: { predicates: [counter('listeners', 0), counter('cache', 5)], timeoutMs: retained ? 120 : 1500, stableMs: 40 },
  });
  const commands = [];
  const oracle = [];
  const cdp = new EventEmitter();
  let ready = false;
  let loads = 0;
  let listeners = 0;
  let cache = 0;
  let documentId = 'fixture-document';
  let phase;
  let init;
  service.session = { id: sessionId, connection: { close: async () => {}, memory: (input, config) =>
    collectMainMemory({ args: input, ...config, cdp, close: async () => {}, sessionTarget: 'fixture-target',
      paths: { ...config.paths, lifecycle: async state => {
        phase = state.phase;
        await config.paths.lifecycle(state);
        if (fault?.phase === phase) {
          if (fault.code === 'CANCELLED') await service.jobs.cancel(service.jobs.active.id);
          else throw new DebuggerError(fault.code);
        }
      } },
      document: async () => ({ documentId, navigationEpoch: 0 }),
      prepare: async () => { if (!missing) init = setTimeout(() => { ready = true; }, 70); return 0; },
      perform: async item => {
        if (item.name === 'load') {
          loads++;
          listeners++;
          cache = Math.min(5, cache + 1);
          if (mutate === 'navigate') documentId = 'other-document';
        }
        if (item.name === 'cleanup' && !retained) listeners = 0;
        const passed = !(item.name === 'cleanup' && mutate === 'failed-cleanup');
        return { passed, steps: [{ id: item.name, status: passed ? 'pass' : 'fail' }] };
      },
      checkPredicate: predicate => ({ init: Number(ready), listeners, cache })[predicate.locator.testId] === predicate.value,
      send: async name => {
        commands.push(name);
        if (name === 'Runtime.getIsolateId') return { id: 'fixture-isolate' };
        if (name === 'HeapProfiler.takeHeapSnapshot') {
          oracle.push({ phase, ready, loads, listeners, cache });
          cdp.emit('HeapProfiler.addHeapSnapshotChunk', { chunk: '{"snapshot":{},"nodes":[],"edges":[],"strings":[]}' });
        }
        return {};
      },
    }) } };
  try {
    const job = await terminal(service, await service.invoke('debug_memory', args));
    const artifactId = job.result.artifactId;
    const record = await service.store.getMemoryArtifact(artifactId);
    const report = await service.invoke('debug_memory', { mode: 'read', artifactId });
    return { job, artifactId, oracle, commands, record, report };
  } finally { clearTimeout(init); }
}

test('three independent gated triples check readiness, workload, semantic cleanup and bounded retention', async t => {
  const { service } = await fixture(t);
  for (const [repeats, explicit] of [[10, true], [20, false], [20, true]]) {
    const { oracle, commands, record, report } = await capture(service, { repeats, explicit });
    assert.equal(record.status, 'complete');
    assert.deepEqual(oracle, [
      { phase: 'S0', ready: true, loads: 0, listeners: 0, cache: 0 },
      { phase: 'S1', ready: true, loads: repeats, listeners: repeats, cache: 5 },
      { phase: 'S2', ready: true, loads: repeats, listeners: 0, cache: 5 },
    ]);
    assert.equal(commands.filter(method => method === 'HeapProfiler.collectGarbage').length, explicit ? 3 : 0);
    assert.deepEqual(record.lifecycle.transitions.map(item => item.phase), snapshotPhases);
    assert.equal(report.lifecycle.planHash, semanticHash(record.plan));
    assert.equal(report.lifecycle.completedLoads, repeats);
    assert.equal(report.lifecycle.readinessVerified, true);
    assert.equal(report.lifecycle.postCleanupVerified, true);
    assert.equal(report.interpretation, 'retention-candidate-only');
    assert.equal(new Set(record.stages.map(stage => stage.namespace)).size, 1);
    assert.equal(new Set(record.stages.map(stage => stage.scope.documentId)).size, 1);
    for (const stage of report.stages) {
      assert.match(stage.sha256, /^[0-9a-f]{64}$/);
      assert(Date.parse(stage.startedAt) <= Date.parse(stage.finishedAt));
      assert(stage.analysisEligibility['v8-self-size-v1']);
    }
    assert(!JSON.stringify(report).includes('fixture-document'));
    assert(!JSON.stringify(report).includes('http://127.0.0.1'));
  }
});

test('missing readiness, failed cleanup, retained listeners and document change leave only real checkpoints', async t => {
  const { service } = await fixture(t);
  const controls = [
    [{ missing: true }, 'readiness', 'TIMEOUT', []],
    [{ mutate: 'failed-cleanup' }, 'cleanup', 'CAPTURE_FAILED', ['S0', 'S1']],
    [{ retained: true, repeats: 20 }, 'postCleanup', 'TIMEOUT', ['S0', 'S1']],
    [{ mutate: 'navigate' }, 'load', 'STALE_PAGE', ['S0']],
    [{ repeats: 20 }, 'S2', undefined, ['S0', 'S1', 'S2']],
  ];
  for (const [options, phase, code, stages] of controls) {
    const { job, report, oracle } = await capture(service, options);
    assert.equal(job.error?.code, code);
    assert.equal(report.lifecycle.phase, phase);
    assert.deepEqual(report.stages.map(stage => stage.stage), stages);
    assert.deepEqual(oracle.map(entry => entry.phase), stages);
  }
});

test('cancellation and limit failures at every lifecycle boundary keep completed stages inspectable', async t => {
  const { service, root } = await fixture(t);
  const saved = [];
  for (const phase of snapshotPhases) {
    for (const code of ['CANCELLED', 'LIMIT_EXCEEDED']) {
      const { artifactId, job, report } = await capture(service, { fault: { phase, code } });
      assert.equal(job.error.code, code);
      assert.equal(report.lifecycle.phase, phase);
      const stages = ['S0', 'S1', 'S2'].filter(stage => snapshotPhases.indexOf(stage) < snapshotPhases.indexOf(phase));
      assert.deepEqual(report.stages.map(stage => stage.stage), stages);
      saved.push({ artifactId, stages });
    }
  }
  await service.shutdown();
  const readOnly = await DiagnosticService.open({ storeDir: root, readOnly: true });
  try {
    for (const { artifactId, stages } of saved) {
      const report = await readOnly.invoke('debug_memory', { mode: 'read', artifactId });
      assert.deepEqual(report.stages.map(stage => stage.stage), stages);
      await assert.rejects(readOnly.store.getMemorySnapshot({ artifactId, stage: 'S2' }), { code: 'ARTIFACT_NOT_FOUND' });
    }
  } finally { await readOnly.shutdown(); }
});

test('bundled workflow forwards typed lifecycle input and resumes a partial report by reference', async () => {
  const input = { url: 'http://127.0.0.1/', prepare: scenario('prepare'), load: scenario('load'), cleanup: scenario('cleanup'),
    repeats: 20, gc: 'explicit-before-each', readiness: { predicates: [counter('init', 1)] },
    postCleanup: { predicates: [counter('listeners', 0)] } };
  const artifactId = 'artifact-' + 'a'.repeat(64);
  const read = { kind: 'three-snapshots', status: 'partial', artifactId, stages: [{ stage: 'S0' }] };
  const api = {
    job: async (name, args) => {
      if (name === 'debug_connect') return { state: 'succeeded', result: { sessionId } };
      if (name === 'debug_close') return { state: 'succeeded' };
      const { url, ...parameters } = input;
      assert.deepEqual(args, { mode: 'three-snapshots', sessionId, ...parameters });
      assert(memoryActionSchema.safeParse(args).success);
      return { state: 'failed', result: { artifactId } };
    },
    call: async (name, args) => {
      if (name === 'debug_capabilities') return { backends: { cdpMemory: { status: 'experimental' } } };
      assert.deepEqual(args, { mode: 'read', artifactId });
      return read;
    },
  };
  assert.deepEqual((await runWorkflow('memory-three-snapshots', input, api)).result, read);
  assert.deepEqual((await runWorkflow('memory-three-snapshots', { artifactId }, api)).result, read);
});
