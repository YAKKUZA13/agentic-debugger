import assert from 'node:assert/strict';
import { test } from 'node:test';
import { planCapture } from '../src/analysis/planner.mjs';
import { fixtureContext, layoutFixture, networkFixture, planStdioProbe, runPlannerFixtures } from '../../../research/R9/run-planner.mjs';

test('healthy scoped network observations are reused before considering a new capture', () => {
  const withNetwork = { ...fixtureContext, entry: networkFixture() };
  const existing = planCapture({ focus: 'network' }, withNetwork);
  assert.equal(existing.status, 'offline-evidence-available');
  assert.equal(existing.offline[0].queryId, 'network.slowest');
  assert.equal(existing.passes.length, 0);
  assert.equal(existing.missing.length, 0);
  const uncertain = planCapture({ focus: 'network' }, { ...withNetwork, entry: networkFixture({ complete: false }) });
  assert.equal(uncertain.passes[0].profile.id, 'baseline');
  assert.equal(uncertain.passes[0].status, 'ready');
});

test('memory evidence is not substituted by a healthy network and depends on real tools and policy', () => {
  const context = { ...fixtureContext, entry: networkFixture() };
  const data = planCapture({ focus: 'network', hypothesis: 'retention' }, context);
  assert.equal(data.passes[0].profile.tool, 'debug_memory');
  assert.equal(data.passes[0].profile.args.mode, 'three-snapshots');
  assert.equal(data.passes[0].status, 'requires-permission');
  const useMemory = planCapture({ focus: 'memory', hypothesis: 'allocation-pressure', allowIntrusive: true }, context);
  assert.equal(useMemory.passes[0].profile.args.mode, 'sampling');
  assert.equal(useMemory.passes[0].status, 'needs-preflight');
  const missing = planCapture({ focus: 'memory' }, { ...context, backends: { ...context.backends, cdpMemory: { status: 'unavailable' } } });
  assert.deepEqual(missing.passes[0].prerequisites, ['cdpMemory']);
  assert.equal(missing.passes[0].status, 'unavailable');
});

test('layout planning distinguishes a known graph relationship from unrelated verified schema presence', () => {
  const valid = planCapture({ focus: 'layout' }, { ...fixtureContext, entry: layoutFixture(true) });
  assert.equal(valid.passes.length, 0);
  assert.ok(valid.offline.some(item => item.queryId === 'evidence.graph'));
  const uncertain = planCapture({ focus: 'layout' }, { ...fixtureContext, entry: layoutFixture(false) });
  assert.equal(uncertain.offline[0].status, 'unavailable');
  assert.equal(uncertain.passes[0].profile.id, 'trace-layout-v1');
  assert.equal(uncertain.passes[0].status, 'requires-permission');
  const worker = planCapture({ focus: 'worker' }, fixtureContext);
  assert.equal(worker.passes.length, 0);
  assert.equal(worker.unmeasurable[0].evidence, 'worker-message-dependency');
});

test('busy, budget and verification profiles have distinct preconditions and exclusive passes', () => {
  const requestedProfiles = ['baseline', 'cpu', 'heap', 'cdp-full'];
  const plan = planCapture({ focus: 'network', requestedProfiles, allowIntrusive: true,
    budget: { maxPasses: 1, captureMs: 2000, totalCaptureMs: 2000 } }, { ...fixtureContext, busy: true });
  assert.equal(plan.budget.plannedCaptureMs, 2000);
  assert.equal(plan.passes[0].status, 'wait-for-resource');
  assert.equal(plan.passes[1].status, 'over-budget');
  assert.ok(plan.conflicts.some(item => item.profiles.includes('cpu') && item.profiles.includes('heap') &&
    item.policy === 'separate-passes'));

  const criteria = { contract: { captureProfile: 'cpu' } };
  const verification = planCapture({ focus: 'verification', performanceVerification: true, allowIntrusive: true },
    { ...fixtureContext, criteria });
  assert.equal(verification.passes[0].profile.id, 'cpu');
  assert.equal(verification.passes[0].status, 'incompatible');
  const scopedCpu = planCapture({ focus: 'verification', allowIntrusive: true }, { ...fixtureContext, criteria });
  assert.equal(scopedCpu.passes[0].status, 'needs-preflight');
  assert.throws(() => planCapture({ focus: 'network', arbitraryTarget: 'https://other.invalid' }, fixtureContext));
});

test('R9 planner corpus is deterministic and offline stdio launch leaves the store without runs', async () => {
  const outcomes = runPlannerFixtures();
  assert.equal(outcomes.length, 7);
  assert.ok(outcomes.every(row => !row.fixedFull.executed && !row.targeted.executed));
  const live = await planStdioProbe();
  assert.equal(live.sessionsLaunched, 0);
  assert.equal(live.confirmedStoreRuns, 0);
});

test('trace diagnostics select a narrow profile and clamp a recommendation to operator policy', () => {
  for (const [hypothesis, id] of [
    ['interaction-trace', 'trace-interaction-v1'], ['layout-overlap', 'trace-layout-v1'], ['gc-investigation', 'trace-gc-v1'],
  ]) {
    const plan = planCapture({ hypothesis, allowIntrusive: true,
      budget: { maxPasses: 1, captureMs: 10000, totalCaptureMs: 5000 } }, fixtureContext);
    const [pass] = plan.passes;
    assert.equal(pass.profile.args.capture, id);
    assert.equal(pass.captureMs, 5000);
    assert.equal(pass.profile.tracePolicy.cpuSampling, false);
    assert.equal(pass.profile.tracePolicy.gpuSampling, false);
    assert.equal(plan.budget.plannedCaptureMs, 5000);
  }
  const omitted = planCapture({ focus: 'graphics', allowIntrusive: true }, fixtureContext);
  assert.equal(omitted.passes.length, 0);
  assert.equal(omitted.unmeasurable[0].evidence, 'gpu-command-timing');
});

test('allocation planning fingerprints inclusion and rejects an over-budget estimate', () => {
  const args = { hypothesis: 'allocation-pressure', allowIntrusive: true, requestedProfiles: ['baseline'] };
  const live = planCapture(args, fixtureContext);
  const collected = planCapture({ ...args, allocation: { inclusion: 'minor-and-major', budget: {
    maxProfileBytes: 8192, estimatedAllocationBytesPerSecond: 100_000_000,
  } } }, fixtureContext);
  assert.equal(collected.passes[0].status, 'over-budget');
  assert.equal(collected.passes[0].profile.args.inclusion, 'minor-and-major');
  assert.notEqual(collected.passes[0].allocation.methodFingerprint, live.passes[0].allocation.methodFingerprint);
  assert.equal(collected.conflicts[0].policy, 'separate-passes');
});

test('layout planner keeps gaps in companion coverage and clock uncertainty visible', () => {
  const entry = layoutFixture(true);
  for (const patch of [{ droppedCount: 1 }, { status: 'partial' }, {
    interval: { startMs: 1, endMs: 2, clockId: 'doc' },
  }]) {
    const evidence = { ...entry.evidence, coverage: entry.evidence.coverage.map(row =>
      row.sourceId === 'browser-loaf' ? { ...row, ...patch } : row) };
    const plan = planCapture({ focus: 'layout' }, { ...fixtureContext, entry: { ...entry, evidence } });
    assert.equal(plan.passes[0].profile.id, 'trace-layout-v1');
    assert.equal(plan.passes[0].status, 'requires-permission');
    assert.equal(plan.missing.length, 1);
  }
  const clockGap = planCapture({ focus: 'layout' }, { ...fixtureContext, entry: layoutFixture(false) });
  const graph = clockGap.offline.find(row => row.queryId === 'evidence.graph');
  assert.equal(graph.parameters.graphView, 'counterevidence');
  assert.equal(graph.parameters.graphFocus, 'frame');
  assert.equal(graph.refs.length, 2);
});

test('disjoint layout rows support offline inspection only with complete pair coverage', () => {
  const entry = layoutFixture(true);
  const evidence = { ...entry.evidence, observations: entry.evidence.observations.map(row =>
    row.sourceId === 'perfetto-layout' ? { ...row, startMs: 100, endMs: 105 } : row) };
  const plan = planCapture({ focus: 'layout' }, { ...fixtureContext, entry: { ...entry, evidence } });
  assert.equal(plan.status, 'offline-evidence-available');
  assert.equal(plan.passes.length, 0);
  assert.equal(plan.offline.find(row => row.queryId === 'evidence.graph').parameters.graphView, 'counterevidence');

  const pending = { ...evidence, coverage: evidence.coverage.map(row =>
    row.sourceId === 'perfetto-layout' ? { ...row, pendingCount: 1 } : row) };
  const incomplete = planCapture({ focus: 'layout' }, { ...fixtureContext, entry: { ...entry, evidence: pending } });
  assert.equal(incomplete.passes[0].profile.id, 'trace-layout-v1');
});
