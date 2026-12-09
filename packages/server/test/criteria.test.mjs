import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import historical from '../../../test/fixtures/c34-criterion-golden.json' with { type: 'json' };
import { historicalGolden, makeAttempt, plan, stdioProbe } from '../../../research/C34/run.mjs';
import {
  assertRegisteredAttempt, decideRegistered, registerCriteria, validateRegisteredSeries, verificationMarkdown,
} from '../src/analysis/criteria.mjs';
import { ArtifactStore } from '../src/storage/store.mjs';

async function temporaryStore(context) {
  const parent = await realpath(tmpdir());
  const directory = await mkdtemp(join(parent, 'agentic-criteria-test-'));
  const storage = await ArtifactStore.open(directory);
  context.after(async () => {
    await storage.close();
    const target = await realpath(directory);
    if (dirname(target) === parent && basename(target).startsWith('agentic-criteria-test-')) await rm(target, { recursive: true, force: true });
  });
  return storage;
}

function reversed(value) {
  if (Array.isArray(value)) return value.map(reversed);
  return value && typeof value === 'object'
    ? Object.fromEntries(Object.entries(value).reverse().map(([key, child]) => [key, reversed(child)]))
    : value;
}

test('reordered keys preserve criteria hash, amendments create distinct immutable artifacts', async context => {
  const store = await temporaryStore(context);
  const control = await registerCriteria(store, plan());
  const equivalent = await registerCriteria(store, reversed(plan()));
  assert.equal(equivalent.criteriaHash, control.criteriaHash);
  assert.notEqual(equivalent.criteriaId, control.criteriaId);
  assert.notEqual(equivalent.experimentId, control.experimentId);
  await assert.rejects(registerCriteria(store, { ...plan(), predecessor: control.criteriaId, amendmentReason: 'same settings' }),
    { code: 'CRITERIA_IMMUTABLE' });
  await assert.rejects(registerCriteria(store, { ...plan(), amendmentReason: 'missing predecessor' }), { code: 'INVALID_ARGUMENT' });
  const changed = plan();
  changed.metrics[0].value = 0.06;
  const successor = await registerCriteria(store, { ...changed, predecessor: control.criteriaId, amendmentReason: 'New trial' });
  assert.notEqual(successor.criteriaHash, control.criteriaHash);
  assert.equal((await store.getCriteria(successor.criteriaId)).predecessor, control.criteriaId);
  assert.equal((await store.getCriteria(control.criteriaId)).contract.metrics[0].value, 0.05);
});

test('each attempt belongs to an immutable arm, revision and temporal reservation', async context => {
  const store = await temporaryStore(context);
  const registration = await registerCriteria(store, plan());
  const registered = await store.getCriteria(registration.criteriaId);
  const baseline = await makeAttempt(store, registration, 'baseline', 100);
  const current = await makeAttempt(store, registration, 'current', 98);
  const ledger = await store.getCriteriaAttempts(registration.criteriaId);
  const binding = validateRegisteredSeries(registered, registration.criteriaId, ledger, [baseline], [current]);
  const manifest = await store.getRun(baseline);
  assert.doesNotThrow(() => assertRegisteredAttempt(registered, binding, manifest, 'baseline', 1));
  assert.throws(() => assertRegisteredAttempt(registered, binding, { ...manifest, createdAt: '2020-01-01' }, 'baseline', 1),
    { code: 'PRECONDITION_FAILED' });
  assert.throws(() => assertRegisteredAttempt(registered, binding, { ...manifest, revision: 'drift' }, 'baseline', 1),
    { code: 'PRECONDITION_FAILED' });
  assert.throws(() => validateRegisteredSeries(registered, registration.criteriaId, ledger, [current], [baseline]),
    { code: 'PRECONDITION_FAILED' });
  assert.throws(() => validateRegisteredSeries(registered, registration.criteriaId, ledger, [], [current]),
    { code: 'PRECONDITION_FAILED' });
  await assert.rejects(makeAttempt(store, registration, 'current', 101), { code: 'PRECONDITION_FAILED' });
});

function decisionFixture() {
  const criteriaRef = 'criteria-bound-fixture';
  const registration = plan();
  const contract = { ...registration, scenarioHash: 'registered-scenario' };
  const registered = { experimentId: 'experiment-fixture', criteriaHash: 'registered-hash', contract };
  const metric = {
    status: 'measured', unit: 'ms',
    baseline: { n: 1, median: 100, attempts: [{ eligibility: 'eligible', definitionVersion: '1', sourceRefs: [{}], sourceCoverageRefs: [{}], windowId: 'window', evidenceRefs: ['before'] }] },
    current: { n: 1, median: 92, attempts: [{ eligibility: 'eligible', definitionVersion: '1', sourceRefs: [{}], sourceCoverageRefs: [{}], windowId: 'window', evidenceRefs: ['after'] }] },
    relativeDelta: { status: 'measured', unit: 'ratio', value: -0.08 },
  };
  const comparison = {
    schemaVersion: 2, criteriaRef, criteriaHash: registered.criteriaHash, experimentId: registered.experimentId,
    scenarioHash: contract.scenarioHash, baselineRunIds: ['baseline'], currentRunIds: ['current'],
    matching: { pairing: 'unpaired', maxExcludedPerArm: 0 },
    comparability: { status: 'comparable', reasons: [] },
    counts: { baseline: { functionalFail: 0, functionalInconclusive: 0 }, current: { functionalFail: 0, functionalInconclusive: 0 } },
    metrics: { 'network.duration.max': metric, 'tasks.longMain.max': metric },
  };
  return { criteriaRef, registered, comparison };
}

test('all mandatory checks and provenance govern pass; functional failure governs overall fail', () => {
  const { criteriaRef, registered, comparison } = decisionFixture();
  const decide = () => decideRegistered(comparison, registered, criteriaRef);
  assert.equal(decide().acceptanceStatus, 'pass');
  assert.match(verificationMarkdown(decide()), /Acceptance \*\*pass\*\*/);
  comparison.metrics['tasks.longMain.max'] = { ...comparison.metrics['tasks.longMain.max'], status: 'unavailable' };
  assert.equal(decide().acceptanceStatus, 'inconclusive');
  comparison.metrics['network.duration.max'].current.attempts[0].sourceRefs = [];
  assert.equal(decide().checks[1].reason, 'Metric provenance is missing');
  assert.equal(decide().acceptanceStatus, 'inconclusive');
  comparison.counts.current.functionalFail = 1;
  assert.equal(decide().acceptanceStatus, 'fail');
  assert.throws(() => decideRegistered(comparison, registered, 'criteria-wrong'), { code: 'CRITERIA_IMMUTABLE' });
});

test('C34 golden reproduces the recorded criterion and preserves historical native scope', () => {
  const result = historicalGolden();
  assert.deepEqual(result.authoritativeJson, historical);
  assert.equal(result.historicalNativeStatus, 'inconclusive');
  assert.equal(result.acceptance, 'fail');
  assert.ok(Math.abs(result.authoritativeJson.checks[1].observed * 100 + 3.177257525083612) < 1e-10);
  assert.match(result.markdown, /recorded-p95 \*\*fail\*\*/);
});

test('C34 reaches immutable registration, verification and override refusal through real stdio', async () => {
  const result = await stdioProbe();
  assert.equal(result.oldUnregisteredRunRejected, 'PRECONDITION_FAILED');
  assert.equal(result.callerOverrideRejected, 'CRITERIA_IMMUTABLE');
  assert.equal(result.crossExperimentVerificationRejected, 'CRITERIA_IMMUTABLE');
});

test('registered direct trace attempts retain the selected policy fingerprint', async context => {
  const store = await temporaryStore(context);
  const { tracePolicyFingerprint } = await import('../src/trace-capture.mjs');
  const captureProfile = 'trace-layout-v1';
  const registration = await registerCriteria(store, { ...plan(), captureProfile });
  const criteria = await store.getCriteria(registration.criteriaId);
  const { contract } = criteria;
  assert.equal(contract.tracePolicyFingerprint, tracePolicyFingerprint(captureProfile));
  const membership = { criteriaRef: registration.criteriaId, criteriaHash: registration.criteriaHash,
    experimentId: registration.experimentId, arm: 'baseline', attemptIndex: 0 };
  const manifest = { scenarioId: contract.scenarioId, scenarioHash: contract.scenarioHash,
    revision: contract.arms.baseline, captureMode: captureProfile, createdAt: new Date().toISOString(), experiment: membership,
    environment: { tracePolicyFingerprint: contract.tracePolicyFingerprint } };
  assert.doesNotThrow(() => assertRegisteredAttempt(criteria, membership, manifest, 'baseline', 0));
  manifest.environment.tracePolicyFingerprint = tracePolicyFingerprint('trace-interaction-v1');
  assert.throws(() => assertRegisteredAttempt(criteria, membership, manifest, 'baseline', 0), { code: 'PRECONDITION_FAILED' });
});

test('incompatible criteria fail before storing a scenario or spending an attempt', async () => {
  const cases = [
    [{ metricId: 'heap.retained.bytes' }, 'METRIC_DEFINITION_UNSUPPORTED'],
    [{ definitionVersion: '999' }, 'METRIC_DEFINITION_UNSUPPORTED'],
    [{ metricId: 'scenario.duration.median' }, 'METRIC_DEFINITION_UNSUPPORTED'],
    [{ operator: 'lte', unit: 'count' }, 'METRIC_UNIT_MISMATCH'],
    [{ metricId: 'cpu.sample.weight' }, 'METRIC_CPU_PROFILE_REQUIRED'],
    [{ metricId: 'frame.raf.interval.max' }, 'METRIC_FRAME_PROBE_REQUIRED'],
    [{ metricId: 'phase.work.duration.median' }, 'METRIC_PHASE_REQUIRED'],
  ];
  for (const [changes, code] of cases) {
    const raw = plan();
    Object.assign(raw.metrics[0], changes);
    await assert.rejects(registerCriteria({}, raw), { code });
  }
});
