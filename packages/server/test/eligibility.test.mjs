import assert from 'node:assert/strict';
import { test } from 'node:test';
import { metricAssessmentSchema } from '../src/evidence/measurement-contract.mjs';
import { compare, verify } from '../src/analysis/comparison.mjs';
import { measured, normalizeEvidence } from '../src/evidence/index.mjs';

const metricId = 'network.duration.max';
const cpuMetric = 'cpu.sample.weight';
const targetId = 'fixture-target';
const clockId = 'cdp-network';

function attempt(runId, duration, mutate = () => {}) {
  const manifest = {
    runId, status: 'partial', scenarioHash: 'known-scenario', captureMode: 'standard', durationMs: 120,
    assertions: [{ id: 'ready', kind: 'textVisible', status: 'pass' }],
    steps: [{ id: 'click', status: 'pass' }],
    environment: { browserVersion: 'Chrome/158', backendVersion: '1.14', backendSchemaHash: 'test',
      os: 'win32', arch: 'x64', hardware: {}, headless: true, viewport: {}, reset: {}, captureMode: 'standard' },
  };
  const observations = [{
    id: 'network-observation-' + runId, kind: 'network', sourceId: 'network', sourceRefs: [],
    context: { targetId, clockId }, startMs: 12, endMs: 12 + duration,
    data: { statusCode: 200 }, metrics: { duration: measured(duration, 'ms', 'cdp-request-to-loading-finished') },
  }];
  const coverage = [
    { sourceId: 'network', adapterVersion: '2', status: 'complete', scope: { targetId }, reasons: [], droppedCount: 0,
      observedCount: 1, interval: { clockId, startMs: 3, endMs: Math.max(130, 13 + duration) },
      limits: { maxEntries: 2048, windowDefinition: 'workload-actions-and-settle' } },
    { sourceId: 'perfetto-cpu', adapterVersion: '1', status: 'unavailable', scope: {}, reasons: ['NO_PROFILE'], observedCount: 0 },
  ];
  const clocks = [{ clockId, nativeUnit: 's', status: 'verified', method: 'cdp-renderer-timeticks', captureStartNative: 30 }];
  mutate({ manifest, observations, coverage, clocks });
  const evidence = normalizeEvidence({ runId, observations, coverage, clocks });
  manifest.artifacts = [{ id: evidence.artifactId, kind: 'evidence' }];
  const report = { runId, metrics: { [metricId]: measured(duration, 'ms', 'legacy-summary') } };
  return { manifest, evidence, report };
}

const check = { metricId, operator: 'decreaseByAtLeast', value: 0.1, unit: 'ratio' };
const options = { schemaVersion: 2, metricIds: [metricId, cpuMetric, 'network.httpError.count'] };

function result(baseline, current, extra = {}) {
  return compare([baseline], [current], { ...options, ...extra });
}

test('C33 partial run compares validated network scope and keeps CPU and legacy comparison unavailable', () => {
  const baseline = attempt('baseline', 92);
  const current = attempt('current', 74, ({ manifest }) => { manifest.environment.perfettoVersion = '59.1'; });
  const comparison = result(baseline, current);
  assert.equal(comparison.comparability.status, 'comparable');
  assert.equal(comparison.counts.baseline.eligibleCompleted, 0);
  assert.equal(comparison.metrics[metricId].status, 'measured');
  assert.equal(comparison.metrics[metricId].absoluteDelta, -18);
  const sample = comparison.metrics[metricId].baseline.attempts[0];
  assert.equal(metricAssessmentSchema.parse(sample).eligibility, 'eligible');
  assert.equal(sample.scope.targetId, targetId);
  assert.equal(sample.scope.clockId, clockId);
  assert.equal(sample.sourceCoverageRefs[0].sourceId, 'network');
  assert.deepEqual(sample.evidenceRefs, [{ artifactId: baseline.evidence.artifactId, observationId: baseline.evidence.observations[0].id }]);
  assert.match(sample.windowId, /^window-/);
  assert.equal(comparison.metrics['network.httpError.count'].current.median, 0);
  assert.equal(comparison.metrics[cpuMetric].current.attempts[0].eligibility, 'unavailable');
  assert.equal(comparison.metrics[cpuMetric].current.attempts[0].value, undefined);
  assert.equal(verify(comparison, { minSuccessfulRunsPerVariant: 1, metrics: [check] }).status, 'pass');
  assert.equal(verify(comparison, { minSuccessfulRunsPerVariant: 1, metrics: [{ ...check, metricId: cpuMetric }] }).status, 'inconclusive');
  assert.equal(compare([baseline], [current], { metricIds: [metricId] }).metrics[metricId].status, 'unavailable');
});

test('missing window, broken native clock, source/scope mismatch and wrong method cannot pass', () => {
  const variations = [
    ['WORKLOAD_WINDOW_UNVERIFIED', ({ coverage }) => { delete coverage[0].interval; }],
    ['WORKLOAD_WINDOW_UNVERIFIED', ({ coverage }) => { coverage[0].interval.endMs = 20; }],
    ['NATIVE_CLOCK_UNVERIFIED', ({ clocks }) => { clocks[0].status = 'unverified'; }],
    ['NATIVE_CLOCK_UNVERIFIED', ({ clocks }) => { clocks[0].nativeUnit = 'ms'; }],
    ['OBSERVATION_SCOPE_OR_CLOCK_MISMATCH', ({ observations }) => { observations[0].context.targetId = 'other-target'; }],
    ['OBSERVATION_SCOPE_OR_CLOCK_MISMATCH', ({ observations, clocks }) => {
      const otherClock = 'other-clock';
      clocks.push({ ...clocks[0], clockId: otherClock });
      observations[0].context.clockId = otherClock;
    }],
    ['INVALID_DURATION_MEASUREMENT', ({ observations }) => { observations[0].metrics.duration.method = 'unvalidated-method'; }],
    ['INVALID_DURATION_MEASUREMENT', ({ observations }) => { observations[0].metrics.duration.unit = 'count'; }],
    ['INVALID_DURATION_MEASUREMENT', ({ observations }) => { observations[0].metrics.duration.value = 2; }],
    ['SOURCE_SAMPLE_COUNT_MISMATCH', ({ coverage }) => { coverage[0].observedCount = 2; }],
    ['WORKLOAD_WINDOW_UNVERIFIED', ({ manifest }) => { delete manifest.durationMs; }],
  ];
  for (const [reason, mutate] of variations) {
    const comparison = result(attempt('baseline', 92), attempt('current', 74, mutate));
    assert.deepEqual(comparison.metrics[metricId].current.attempts[0].reasons, [reason]);
    assert.equal(comparison.metrics[metricId].current.attempts[0].value, undefined);
    assert.equal(verify(comparison, { minSuccessfulRunsPerVariant: 1, metrics: [check] }).status, 'inconclusive');
  }
});

test('partial source and incomplete requests preserve exclusion reasons, failed warmup has no eligible values', () => {
  const variations = [
    ['partial-estimate', 'REQUIRED_SOURCE_PARTIAL', ({ coverage }) => { coverage[0].droppedCount = 1; }],
    ['partial-estimate', 'REQUESTS_INCOMPLETE_IN_WINDOW', ({ observations }) => { observations[0].data.loadingFailed = true; }],
    ['ineligible', 'WORKLOAD_OR_ASSERTION_FAILED', ({ manifest }) => { manifest.status = 'failed'; manifest.assertions = []; }],
  ];
  for (const [eligibility, reason, mutate] of variations) {
    const current = attempt('current', 74, mutate);
    const comparison = result(attempt('baseline', 92), current);
    assert.equal(comparison.metrics[metricId].current.attempts[0].eligibility, eligibility);
    assert.deepEqual(comparison.metrics[metricId].current.attempts[0].reasons, [reason]);
    assert.equal(verify(comparison, { minSuccessfulRunsPerVariant: 1, metrics: [check] }).status, 'inconclusive');
  }
  const bad = result(attempt('baseline', 92), attempt('current', 74, ({ manifest }) => { manifest.assertions[0].status = 'fail'; }));
  assert.equal(verify(bad, { minSuccessfulRunsPerVariant: 1, metrics: [check] }).status, 'fail');
});

test('ordered pairing excludes both sides and requires the declared missingness budget', () => {
  const baseline = [attempt('baseline-a', 100), attempt('baseline-b', 110), attempt('baseline-c', 120)];
  const current = [attempt('current-a', 95), attempt('current-b', 11), attempt('current-c', 88,
    ({ coverage }) => { coverage[0].status = 'partial'; })];
  const strict = compare(baseline, current, { ...options, matching: { pairing: 'ordered-pairs' } });
  assert.equal(strict.metrics[metricId].status, 'unavailable');
  assert.deepEqual(strict.metrics[metricId].excluded, { baseline: 1, current: 1 });
  assert.equal(strict.metrics[metricId].current.attempts.length, 3);

  const tolerant = compare(baseline, current, { ...options, matching: { pairing: 'ordered-pairs', maxExcludedPerArm: 1 } });
  assert.deepEqual(tolerant.metrics[metricId].pairedDeltas.values, [-5, -99]);
  assert.equal(tolerant.metrics[metricId].baseline.attempts[2].exclusionReason, 'PAIRED_ATTEMPT_INELIGIBLE');
  assert.equal(tolerant.metrics[metricId].baseline.attempts[2].included, false);
  assert.ok(Math.abs(tolerant.metrics[metricId].relativeDelta.value + 0.475) < 1e-12);
  assert.equal(verify(tolerant, { minSuccessfulRunsPerVariant: 3, metrics: [check] }).status, 'inconclusive');
});

test('comparability still requires same capture profile, definition and numerical criteria units', () => {
  const baseline = attempt('baseline', 92);
  const current = attempt('current', 74);
  const comparison = result(baseline, current);
  const badUnit = { metricId, operator: 'lte', value: 100, unit: 'count' };
  assert.equal(verify(comparison, { minSuccessfulRunsPerVariant: 1, metrics: [badUnit] }).status, 'inconclusive');
  current.manifest.environment.captureMode = 'extended';
  current.manifest.captureMode = 'extended';
  const mixed = result(baseline, current);
  assert.equal(mixed.comparability.status, 'inconclusive');
  assert.equal(mixed.metrics[metricId].status, 'unavailable');
  assert.notEqual(mixed.metrics[metricId].baseline.attempts[0].captureFingerprint, mixed.metrics[metricId].current.attempts[0].captureFingerprint);
});

test('unregistered and unavailable metrics cannot satisfy typed criteria', () => {
  const unknown = 'frame.interval.p99';
  const unavailable = ({ coverage }) => { coverage[0].status = 'unavailable'; };
  const comparison = result(attempt('baseline', 92), attempt('current', 74, unavailable), {
    metricIds: [unknown, metricId],
  });
  for (const [id, reason] of [[unknown, 'METRIC_DEFINITION_UNREGISTERED'], [metricId, 'REQUIRED_SOURCE_UNAVAILABLE']]) {
    const sample = metricAssessmentSchema.parse(comparison.metrics[id].current.attempts[0]);
    assert.deepEqual(sample.reasons, [reason]);
    assert.equal(sample.value, undefined);
    assert.equal(verify(comparison, {
      minSuccessfulRunsPerVariant: 1, metrics: [{ ...check, metricId: id }],
    }).status, 'inconclusive');
  }
});

const observerIds = [
  'runtime.pageError.count', 'tasks.longMain.count', 'tasks.longMain.total', 'tasks.longMain.max',
  'interaction.duration.median', 'interaction.inputDelay.max', 'interaction.presentationDelayEstimate.max',
];

function observerFixture({ observations, coverage, clocks }) {
  const documentId = 'document-fixture';
  clocks.push(
    { clockId: documentId, nativeUnit: 'ms', status: 'unverified', method: 'document-performance-now',
      captureStartNative: 200, timeOrigin: 1000 },
    { clockId: 'runtime', nativeUnit: 'ms', status: 'verified', method: 'uncaught-page-error-count' },
  );
  for (const [sourceId, count, windowDefinition, thresholdMs] of [
    ['runtime', 0, 'workload-actions-and-settle-runtime-receipts'],
    ['long-task', 2, 'main-document-observer-capture', 50],
    ['event-timing', 4, 'main-document-observer-capture', 16],
  ]) {
    const runtime = sourceId === 'runtime';
    coverage.push({ sourceId, observedCount: count, droppedCount: 0, adapterVersion: '2', status: 'complete',
      scope: runtime ? { targetId } : { targetId, documentId }, reasons: [],
      interval: { clockId: runtime ? 'runtime' : documentId, startMs: 0, endMs: 400 },
      limits: { windowDefinition, maxEntries: 500, ...(thresholdMs && { thresholdMs }),
        ...(sourceId === 'event-timing' && { precisionMs: 8 }) } });
  }
  const context = { targetId, documentId, clockId: documentId };
  for (const [index, duration] of [50, 80].entries()) {
    const startMs = 20 + 100 * index;
    observations.push({ id: 'task-' + index, kind: 'task', sourceId: 'long-task', context, sourceRefs: [],
      startMs, endMs: startMs + duration, data: { mainThread: true },
      metrics: { duration: measured(duration, 'ms', 'performance-observer-longtask') } });
  }
  for (const [index, [interactionId, duration, inputDelay]] of [[42, 16, 5], [42, 40, 4], [44, 24, 6], [0, 64, 10]].entries()) {
    const startMs = 10 + 20 * index;
    observations.push({ id: 'event-' + index, kind: 'interaction', sourceId: 'event-timing', context, sourceRefs: [],
      startMs, endMs: startMs + duration, data: { interactionId, precisionMs: 8 },
      metrics: { duration: measured(duration, 'ms', 'event-timing-rounded'),
        inputDelay: measured(inputDelay, 'ms', 'event-timing-processingStart-minus-startTime'),
        processing: measured(10, 'ms', 'event-timing-processingEnd-minus-processingStart'),
        presentationDelayEstimate: measured(duration - inputDelay - 10, 'ms', 'event-timing-rounded-remainder') } });
  }
}

test('independent observer metrics use covered windows and positive interaction IDs', () => {
  const baseline = attempt('observer-before', 92, observerFixture);
  const current = attempt('observer-after', 74, fixture => {
    observerFixture(fixture);
    fixture.coverage[0].status = 'partial';
  });
  const comparison = result(baseline, current, { metricIds: [...observerIds, metricId, cpuMetric] });
  const expected = [0, 2, 130, 80, 32, 6, 26];
  for (const [index, id] of observerIds.entries()) {
    assert.equal(comparison.metrics[id].current.median, expected[index], id);
    assert.equal(comparison.metrics[id].current.attempts[0].included, true);
  }
  assert.equal(comparison.metrics['interaction.duration.median'].current.attempts[0].sampleCount, 2);
  assert.equal(comparison.metrics[metricId].status, 'unavailable');
  assert.equal(comparison.metrics[cpuMetric].status, 'unavailable');
  const metrics = [
    { metricId: 'tasks.longMain.max', operator: 'lte', value: 79, unit: 'ms' },
    { metricId, operator: 'lte', value: 100, unit: 'ms' },
  ];
  assert.equal(verify(comparison, { minSuccessfulRunsPerVariant: 1, metrics }).status, 'fail');
});

test('observer metrics reject unknown loss, clipped windows, and incompatible methods', () => {
  const baseline = attempt('observer-valid', 92, observerFixture);
  const controls = [
    ['runtime.pageError.count', 'OBSERVER_WINDOW_OR_SCOPE_UNVERIFIED', ({ coverage }) => { delete coverage[2].droppedCount; }],
    ['runtime.pageError.count', 'OBSERVER_WINDOW_OR_SCOPE_UNVERIFIED', ({ clocks }) => { clocks[2].status = 'unverified'; }],
    ['tasks.longMain.max', 'OBSERVER_SAMPLE_CROSSES_WINDOW', ({ coverage }) => { coverage[3].interval.endMs = 180; }],
    ['tasks.longMain.total', 'INVALID_LONG_TASK_MEASUREMENT', ({ observations }) => { observations[1].metrics.duration.method = 'other'; }],
    ['interaction.duration.median', 'OBSERVER_WINDOW_OR_SCOPE_UNVERIFIED', ({ coverage }) => { coverage[4].limits.thresholdMs = 104; }],
  ];
  for (const [id, reason, change] of controls) {
    const current = attempt('observer-invalid', 74, fixture => { observerFixture(fixture); change(fixture); });
    const sample = result(baseline, current, { metricIds: [id] }).metrics[id].current.attempts[0];
    assert.deepEqual(sample.reasons, [reason]);
    assert.equal(sample.value, undefined);
    assert.equal(sample.included, false);
  }
});
