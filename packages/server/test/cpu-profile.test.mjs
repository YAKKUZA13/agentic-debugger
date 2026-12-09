import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readdir, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { normalizeCpuProfile, startCpuCollector } from '../src/cpu-profile.mjs';
import { normalizeEvidence, publicObservation } from '../src/evidence/index.mjs';
import { assessRunMetrics } from '../src/analysis/comparison.mjs';
import { ArtifactStore } from '../src/storage/store.mjs';
import { queryEvidence } from '../src/analysis/index.mjs';

const origin = 'http://127.0.0.1:8080';
const options = { targetId: 'target-test', isolateId: 'isolate-test', origin, stable: true };
const frame = (functionName, scriptId, url = '') => ({ functionName, scriptId, url, lineNumber: 1, columnNumber: 2 });
const node = (id, callFrame, children = []) => ({ id, callFrame, children });

function fixture() {
  const recursive = frame('buildMatrix', '1', origin + '/matrix.js');
  const sameNamedOtherScript = frame('buildMatrix', '2', origin + '/other.js?token=CANARY');
  return {
    startTime: 1000, endTime: 16000,
    nodes: [node(1, frame('(root)', '0'), [2, 5, 6]), node(2, recursive, [3]),
      node(3, recursive, [4]), node(4, frame('leaf', '1')),
      node(5, sameNamedOtherScript), node(6, frame('(idle)', '0'))],
    samples: [3, 4, 5, 5, 6], timeDeltas: [4800, 1700, 1000, 1000, 3200],
  };
}

test('CPU weights timeDeltas, deduplicates recursive inclusive weight and keeps generated scripts distinct', () => {
  const value = normalizeCpuProfile('cpu-test', fixture(), options);
  assert.equal(value.coverage.status, 'complete');
  assert.equal(value.coverage.limits.sampledUs, 11700);
  assert.equal(value.coverage.limits.gapUs, 3300);
  assert.equal(value.coverage.limits.specialUs, 3200);
  const functions = value.observations.filter(item => item.data.profileRole === 'function');
  const matrix = functions.find(item => item.label === 'buildMatrix' && item.data.scriptId === 1);
  assert.equal(matrix.metrics.selfWeight.value, 4.8);
  assert.equal(matrix.metrics.inclusiveWeight.value, 6.5);
  assert.equal(matrix.metrics.inclusiveSamples.value, 2);
  assert.equal(matrix.data.generatedPath, 'matrix.js');
  const other = functions.find(item => item.label === 'buildMatrix' && item.data.scriptId === 2);
  assert.equal(other.metrics.selfWeight.value, 2);
  assert.equal(other.metrics.selfSamples.value, 2);
  assert.equal(other.data.generatedPath, undefined);
  assert.doesNotMatch(JSON.stringify(publicObservation(other, { functionNames: true })), /CANARY|other\.js/);

  const evidence = normalizeEvidence({ runId: 'cpu-test', observations: value.observations, clocks: value.clocks, coverage: [value.coverage] });
  const hot = queryEvidence(evidence, 'cpu.topFunctions', { topK: 3 }).rows;
  assert.equal(hot[0].label, 'buildMatrix');
  assert.equal(hot[0].metrics.selfWeight.value, 4.8);
  const stack = queryEvidence(evidence, 'cpu.callStacks', { topK: 1 }).rows[0];
  assert.deepEqual(stack.data.frames, ['buildMatrix', 'buildMatrix', '(root)']);
  assert.throws(() => queryEvidence(evidence, 'cpu.topFunctions', { windowStartMs: 1, windowEndMs: 5 }), { code: 'UNSUPPORTED_CAPABILITY' });
});

test('missing samples, malformed trees and invalid time deltas stay unavailable', () => {
  for (const change of [
    profile => { profile.samples.pop(); },
    profile => { profile.timeDeltas[0] = -1; },
    profile => { profile.timeDeltas[0] = 50_000; },
    profile => { profile.nodes[0].children.push(3); },
    profile => { profile.nodes[1].children = []; profile.nodes[2].children = [2, 4, 3]; },
  ]) {
    const raw = fixture();
    change(raw);
    assert.equal(normalizeCpuProfile('cpu-test', raw, options).coverage.status, 'unavailable');
  }
  assert.equal(normalizeCpuProfile('cpu-test', fixture(), { ...options, stable: false }).coverage.status, 'unavailable');
});

test('collector stops a dispatched profile after cancellation and disables its domain', async () => {
  const controller = new AbortController();
  const calls = [];
  let ended = false;
  const collector = startCpuCollector({
    signal: controller.signal, close: async () => { ended = true; },
    send: async (method, args) => {
      calls.push({ method, args });
      if (method === 'Runtime.getIsolateId') return { id: 'existing-isolate' };
      if (method === 'Profiler.start') {
        controller.abort();
        return new Promise(() => {});
      }
      if (method === 'Profiler.stop') return { profile: fixture() };
      return {};
    },
  });
  await assert.rejects(collector.begin(), { name: 'AbortError' });
  assert.equal((await collector.finish()).stable, false);
  assert.deepEqual(calls.map(item => item.method), [
    'Runtime.getIsolateId', 'Profiler.enable', 'Profiler.setSamplingInterval', 'Profiler.start',
    'Profiler.stop', 'Runtime.getIsolateId', 'Profiler.disable',
  ]);
  assert.deepEqual(calls[2].args, { interval: 1000 });
  assert.equal(ended, false);
});

test('a failed native stop cannot leave an owned renderer open', async () => {
  let closed = false;
  const calls = [];
  const collector = startCpuCollector({
    signal: new AbortController().signal, close: async () => { closed = true; },
    send: async method => {
      calls.push(method);
      if (method === 'Runtime.getIsolateId') return { id: 'stable-isolate' };
      if (method === 'Profiler.stop') throw Object.assign(new Error('private-error'), { code: 'BROWSER_DISCONNECTED' });
      return {};
    },
  });
  await collector.begin();
  const result = await collector.finish();
  assert.equal(result.code, 'BROWSER_DISCONNECTED');
  assert.ok(calls.includes('Profiler.disable'));
  assert.equal(closed, true);
});

test('CPU raw profile is integrity checked and only exported after explicit owner opt-in', async context => {
  const parent = await realpath(tmpdir());
  const directory = await mkdtemp(join(parent, 'cpu-profile-test-'));
  const store = await ArtifactStore.open(directory, { allowRaw: true });
  context.after(async () => {
    await store.close();
    const target = await realpath(directory);
    if (dirname(target) === parent && basename(target).startsWith('cpu-profile-test-')) await rm(target, { recursive: true, force: true });
  });
  const { runId } = await store.beginRun({ captureMode: 'cpu' });
  const profile = fixture();
  const normalized = normalizeCpuProfile(runId, profile, options);
  const manifest = await store.finalizeRun(runId, { status: 'completed', cpuProfile: profile,
    evidence: { ...normalized, coverage: [normalized.coverage] } });
  assert.equal(manifest.status, 'completed');
  assert.equal(manifest.artifacts.find(item => item.kind === 'cpu-profile').private, true);
  await store.cpuProfilePath(runId);
  const publicBundle = await store.exportRuns([runId]);
  assert.ok(!(await readdir(join(directory, 'exports', publicBundle.artifactId))).some(file => file.endsWith('.cpuprofile')));
  const localRaw = await store.exportRuns([runId], { includeRaw: true });
  assert.ok((await readdir(join(directory, 'exports', localRaw.artifactId))).some(file => file.endsWith('.cpuprofile')));
});

test('CPU metric eligibility binds stored weights to the complete native window', () => {
  const raw = fixture();
  raw.samples = [...raw.samples, ...raw.samples, ...raw.samples];
  raw.timeDeltas = [...raw.timeDeltas, ...raw.timeDeltas, ...raw.timeDeltas];
  raw.endTime = raw.startTime + raw.timeDeltas.reduce((total, delta) => total + delta, 0) + 2000;
  const runId = 'cpu-eligibility-test';
  const collected = normalizeCpuProfile(runId, raw, options);
  const evidence = normalizeEvidence({ runId, observations: collected.observations,
    clocks: collected.clocks, coverage: [collected.coverage, {
      sourceId: 'network', adapterVersion: '3', status: 'partial', scope: { targetId: options.targetId },
      observedCount: 0, pendingCount: 1, droppedCount: 0, reasons: ['NETWORK_IN_FLIGHT_AT_WINDOW_END'],
    }] });
  const manifest = { runId, captureMode: 'cpu', status: 'partial', durationMs: 30,
    assertions: [{ id: 'check', status: 'pass' }], artifacts: [
      { id: evidence.artifactId, kind: 'evidence' },
      { id: collected.observations[0].sourceRefs[0].artifactId, kind: 'cpu-profile' },
    ] };
  const id = 'cpu.sample.weight';
  assert.equal(assessRunMetrics({ manifest, evidence }, [id])[id].value, 25.5);
  const sample = evidence.observations.find(row => row.metrics.selfWeight.method === 'cdp-time-deltas-self');
  sample.metrics.selfWeight.method = 'unregistered-weight';
  assert.equal(assessRunMetrics({ manifest, evidence }, [id])[id].eligibility, 'ineligible');
  sample.metrics.selfWeight.method = 'cdp-time-deltas-self';
  evidence.coverage.find(item => item.sourceId === 'cdp-cpu').limits.specialUs -= 500;
  assert.equal(assessRunMetrics({ manifest, evidence }, [id])[id].eligibility, 'ineligible');
});
