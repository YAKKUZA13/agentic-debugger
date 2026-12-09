import assert from 'node:assert/strict';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { queryEvidence } from '../src/analysis/index.mjs';
import { compare, assessRunMetrics } from '../src/analysis/comparison.mjs';
import { decideRegistered, registrationSchema } from '../src/analysis/criteria.mjs';
import { normalizeEvidence } from '../src/evidence/index.mjs';
import { frameDuration, frameSource, normalizeFrameEvidence, startFrameProbe } from '../src/frame-collector.mjs';
import { scenarioSchema } from '../src/scenario.mjs';

const settings = { maxIntervals: 1500, maxDurationMs: 2000, sampleEvery: 1, precisionDigits: 'native', thresholdMs: 16.67 };
const documentId = 'document-frame-fixture';
const maxId = 'frame.raf.interval.max';

function scheduler(overrides = {}, initialVisibility = 'visible') {
  let now = 5;
  let callback;
  let timer;
  let visibilityListener;
  const document = {
    visibilityState: initialVisibility,
    addEventListener(_type, listener) { visibilityListener = listener; },
    removeEventListener() { visibilityListener = undefined; },
  };
  const stop = runInNewContext(`(${startFrameProbe})(settings)`, {
    settings: { ...settings, ...overrides }, performance: { now: () => now }, document,
    requestAnimationFrame(fn) { assert.equal(callback, undefined); callback = fn; return 0; },
    cancelAnimationFrame(id) { assert.equal(id, 0); callback = undefined; },
    setTimeout(fn) { timer = fn; return 0; }, clearTimeout() { timer = undefined; },
  });
  return {
    tick(timestamp) {
      now = Math.max(now, Number.isFinite(timestamp) ? timestamp : now);
      const next = callback;
      callback = undefined;
      next(timestamp);
    },
    hide() { document.visibilityState = 'hidden'; visibilityListener({ isTrusted: true }); },
    expire() { now += settings.maxDurationMs; timer(); },
    finish(reason) {
      const result = JSON.parse(JSON.stringify(stop(reason)));
      assert.equal(callback, undefined);
      assert.equal(timer, undefined);
      assert.equal(visibilityListener, undefined);
      return result;
    },
  };
}

function fixture(durations, options = {}) {
  const probe = scheduler(options.settings);
  probe.tick(4); // Timestamp preceding installation.
  let now = 6;
  probe.tick(now);
  for (const duration of durations) probe.tick(now += duration);
  return probe.finish(options.reason);
}

function attempt(runId, frame, options = {}) {
  const evidence = normalizeEvidence({ runId, ...normalizeFrameEvidence(runId, 'target-fixture', {
    segments: frame ? [{ documentId, timeOrigin: 1000, state: { frame } }, ...(options.extraSegments ?? [])] : [],
    gaps: options.gaps ?? [],
  }, { ...settings, ...options.settings }, options.interrupted) });
  return { evidence, manifest: {
    runId, status: 'partial', artifacts: [{ id: evidence.artifactId, kind: 'evidence' }],
    scenarioHash: 'frame-scenario', durationMs: 1, revision: options.revision,
    steps: [{ id: 'work', status: 'pass' }], assertions: [{ id: 'ready', status: 'pass' }],
    captureMode: 'baseline',
    environment: { browserVersion: 'fixture', backendVersion: 'fixture', backendSchemaHash: 'fixture',
      os: 'fixture', arch: 'fixture', hardware: {}, headless: options.headless ?? true, viewport: {},
      reset: {}, captureMode: 'baseline' },
  } };
}

test('registered frame metrics reduce complete adjacent intervals with nearest rank and native elapsed time', () => {
  const durations = [...Array(98).fill(10), 30, 40];
  const run = attempt('run-frames', fixture(durations));
  const result = assessRunMetrics(run);
  const scope = { clockId: run.evidence.clocks[0].clockId };
  const page = queryEvidence(run.evidence, 'timeline.window', scope, { limit: 1 });
  const next = queryEvidence(run.evidence, 'timeline.window', scope, { limit: 1, cursor: page.nextCursor });
  assert.equal(page.coverage[0].interval.clockId, scope.clockId);
  assert.equal(page.coverage[0].limits.nativeTimestampResolution, 'unknown');
  assert.equal(page.rows[0].data.ordinal, 1);
  assert.equal(next.rows[0].data.ordinal, 2);
  assert.equal(run.evidence.observations.find(row => row.id === result[maxId].evidenceRefs[0].observationId)
    .metrics.duration.value, 40);
  const expected = {
    'frame.raf.interval.p50': 10, 'frame.raf.interval.p95': 10, 'frame.raf.interval.p99': 30,
    [maxId]: 40, 'frame.raf.interval.count': 100, 'frame.raf.rate': 100_000 / 1050,
    'frame.raf.overThreshold.count': 2,
  };
  for (const [id, value] of Object.entries(expected)) {
    assert.equal(result[id].value, value, id);
    assert.equal(result[id].sampleCount, 100, id);
    assert.equal(result[id].eligibility, 'eligible', id);
  }
  assert.equal(assessRunMetrics(attempt('run-threshold', fixture([16, 16]), { settings: { thresholdMs: 16 } }))
    ['frame.raf.overThreshold.count'].value, 0);
  assert.equal(frameDuration(6, 22.6667, 2), 16.67);
  assert.equal(assessRunMetrics(attempt('run-small', fixture([40])))['frame.raf.interval.p99'].reasons[0],
    'FRAME_INSUFFICIENT_INTERVALS');
});

test('invalid timestamps break adjacency, and gaps or caps cannot produce an eligible maximum or zero', () => {
  const probe = scheduler();
  for (const timestamp of [0, -1, 6, 16, 16, 26, NaN, 36, 46, 45, 50, 60]) probe.tick(timestamp);
  const frame = probe.finish();
  assert.deepEqual(frame.samples, [[6, 16, 1], [36, 46, 2], [50, 60, 3]]);
  assert.equal(frame.invalid, 4);
  const saturated = fixture([10, 10, 100], { settings: { maxIntervals: 2 } });
  assert.equal(saturated.dropped, 1);
  assert.equal(saturated.samples.length, 2);
  assert.equal(fixture([10, 10], { settings: { maxIntervals: 2 } }).reason, '');

  for (const [state, options] of [[frame, {}], [saturated, { settings: { maxIntervals: 2 } }],
    [fixture([10, 10], { settings: { sampleEvery: 2 } }), { settings: { sampleEvery: 2 } }],
    [fixture([10]), { interrupted: true }], [fixture([10]), { gaps: ['BFCache restore'] }]]) {
    const run = attempt('run-partial', state, options);
    assert.equal(run.evidence.coverage[0].droppedCount, undefined);
    const metrics = assessRunMetrics(run);
    assert.equal(metrics[maxId].eligibility, 'partial-estimate');
    assert.equal(metrics[maxId].value, undefined);
    assert.equal(metrics['frame.raf.interval.count'].value, undefined);
  }
  const empty = assessRunMetrics(attempt('run-empty', fixture([])));
  assert.equal(empty[maxId].value, undefined);
  assert.equal(empty['frame.raf.interval.count'].value, 0);
  assert.equal(assessRunMetrics(attempt('run-missing'))['frame.raf.interval.count'].value, undefined);
});

test('visibility, duration, cancellation and document boundaries stop or segment frame sampling', () => {
  const hidden = scheduler();
  hidden.tick(10);
  hidden.hide();
  assert.equal(hidden.finish().reason, 'FRAME_VISIBILITY_INTERRUPTED');
  assert.equal(scheduler({}, 'hidden').finish().reason, 'FRAME_VISIBILITY_INTERRUPTED');
  const duration = scheduler();
  duration.expire();
  assert.equal(duration.finish().reason, 'FRAME_DURATION_LIMIT');
  const cancel = scheduler();
  assert.equal(cancel.finish('FRAME_WORKLOAD_INTERRUPTED').reason, 'FRAME_WORKLOAD_INTERRUPTED');

  const extra = { documentId: 'document-reloaded', timeOrigin: 1200, state: { frame: fixture([18]) } };
  const segmented = attempt('run-reload', fixture([10], { reason: 'FRAME_DOCUMENT_PAGEHIDE' }), { extraSegments: [extra] });
  assert.equal(segmented.evidence.observations.filter(row => row.sourceId === frameSource).length, 2);
  assert.equal(new Set(segmented.evidence.observations.map(row => row.context.clockId)).size, 2);
  assert.equal(assessRunMetrics(segmented)[maxId].reasons[0], 'FRAME_DOCUMENT_DISCONTINUITY');
});

test('v2 registered frame max evaluates five deterministic fixture attempts per arm', () => {
  const scenario = { schemaVersion: 1, name: 'Frame delay fixture', startUrl: 'http://127.0.0.1/',
    steps: [{ id: 'work', action: 'waitFor', condition: { kind: 'textVisible', text: 'Ready' } }],
    assertions: [{ id: 'ready', kind: 'textVisible', text: 'Ready' }] };
  assert.equal(scenarioSchema.parse(scenario).measurement.frames, undefined);
  assert.equal(scenarioSchema.parse({ ...scenario, measurement: { frames: {} } }).measurement.frames.sampleEvery, 1);
  assert.equal(scenarioSchema.safeParse({ ...scenario, measurement: { frames: { sampleEvery: 0 } } }).success, false);
  const plan = registrationSchema.parse({
    scenario: { ...scenario, measurement: { frames: {} } }, arms: { baseline: 'before', current: 'after' },
    captureProfile: 'baseline', samplePlan: { attemptsPerArm: 5, minSuccessfulRunsPerVariant: 5 },
    metrics: [{ criterionId: 'frame-max', metricId: maxId, definitionVersion: '1',
      operator: 'decreaseByAtLeast', value: 0.2, unit: 'ratio' }],
  });
  const criteriaRef = 'criteria-local-frames';
  const registration = { criteriaHash: 'hash', experimentId: 'experiment',
    contract: { ...plan, scenarioHash: 'frame-scenario' } };
  const baseline = Array.from({ length: 5 }, (_, i) => attempt(`run-before-${i}`, fixture([10, 50 + i, 10])));
  for (const [delay, expected] of [[30, 'pass'], [47, 'fail'], [null, 'inconclusive']]) {
    const current = Array.from({ length: 5 }, (_, i) =>
      attempt(`run-after-${i}`, delay === null && i === 4 ? undefined : fixture([10, (delay ?? 30) + i, 10])));
    const comparison = { ...compare(baseline, current, { schemaVersion: 2, metricIds: [maxId] }),
      criteriaRef, criteriaHash: registration.criteriaHash, experimentId: registration.experimentId };
    assert.equal(comparison.metrics[maxId].baseline.median, 52);
    if (delay !== null) assert.equal(comparison.metrics[maxId].current.median, delay + 2);
    const verdict = decideRegistered(comparison, registration, criteriaRef);
    assert.equal(verdict.acceptanceStatus, expected);
    assert.equal(verdict.checks[0].status, 'pass');
  }
  const headful = attempt('run-headful', fixture([10, 40]), { headless: false });
  assert.equal(compare(baseline, [headful], { schemaVersion: 2, metricIds: [maxId] }).comparability.status, 'inconclusive');
});
