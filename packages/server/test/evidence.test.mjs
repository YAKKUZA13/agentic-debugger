import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { importOperationReport } from '../../../examples/operation-report.mjs';
import {
  canonicalJson, measured, missing, normalizeEvidence, normalizedArtifactId, observationId, semanticHash,
} from '../src/evidence/index.mjs';
import { importLegacySnapshot } from '../src/evidence/legacy.mjs';
import { ArtifactStore, publicManifest } from '../src/storage/store.mjs';
import { analyze, compare, deriveInteraction, intervalUnionMs, queryEvidence, verify } from '../src/analysis/index.mjs';

const clock = ({ clockId = 'clock-a', ...rest } = {}) => ({ clockId, nativeUnit: 'ms', status: 'verified', method: 'fixture', ...rest });
const coverage = (sourceId, status = 'complete') => ({
  sourceId, status, adapterVersion: '1', scope: { documentId: 'document-a' }, observedCount: 0, reasons: [],
});

function observation(runId, sourceId, kind, key, values = {}) {
  return {
    id: observationId(runId, sourceId, key), sourceId, kind,
    context: { clockId: 'clock-a', documentId: 'document-a', targetId: 'target-a' },
    metrics: {}, sourceRefs: [{ artifactId: normalizedArtifactId(runId) }], ...values,
  };
}

function responsiveness(runId, clockStatus = 'verified') {
  const taskClock = clock({
    clockId: 'clock-b', status: clockStatus, method: 'fixture-mapping',
    referenceClockId: 'clock-a', offsetMs: 120, uncertaintyMs: 0,
  });
  const at = (key, start, end) => observation(runId, 'chrome-trace', 'task', key, {
    startMs: start, endMs: end, data: { mainThread: true },
    context: { clockId: 'clock-b', documentId: 'document-a', targetId: 'target-a', threadId: 'main' },
    metrics: { duration: measured(end - start, 'ms', 'fixture-trace-task') },
  });
  return normalizeEvidence({
    runId,
    observations: [
      at(0, 0, 120), at(1, 25, 100),
      observation(runId, 'event-timing', 'interaction', 2, {
        startMs: 100, endMs: 340, metrics: deriveInteraction(100, 260, 310, 240), data: { interactionId: 7 },
      }),
      observation(runId, 'event-timing', 'interaction', 3, {
        startMs: 115, endMs: 251, metrics: deriveInteraction(115, 200, 249, 136), data: { interactionId: 7 },
      }),
    ],
    clocks: [taskClock, clock()],
    coverage: [coverage('event-timing'), coverage('chrome-trace')],
  });
}

test('Evidence v1 preserves zero and missing, validates clocks, and serializes deterministically', () => {
  const runId = 'run-fixture';
  const input = responsiveness(runId);
  const a = normalizeEvidence(input);
  const b = normalizeEvidence({ ...input, observations: [...input.observations].reverse(), coverage: [...input.coverage].reverse() });
  assert.equal(semanticHash(a), semanticHash(b));
  assert.deepEqual(deriveInteraction(1, 1, 1, 0).inputDelay, measured(0, 'ms', 'event-timing-boundaries'));
  assert.equal(deriveInteraction(0, 20, 40, 35).presentationDelayEstimate.value, 0);
  assert.equal(deriveInteraction(0, 20, 40, 35).presentationDelayEstimate.method, 'event-timing-rounded-remainder-clamped');
  assert.equal(deriveInteraction(0, 20, 40, 30).presentationDelayEstimate.status, 'unavailable');
  assert.throws(() => measured(Infinity, 'ms', 'fixture'), { code: 'INVALID_ARGUMENT' });
  assert.throws(() => normalizeEvidence({ ...input, clocks: [] }), { code: 'INVALID_ARGUMENT' });
  assert.throws(() => normalizeEvidence({
    runId, clocks: [
      clock({ referenceClockId: 'clock-b', offsetMs: 1, uncertaintyMs: 1 }),
      clock({ clockId: 'clock-b', referenceClockId: 'clock-a', offsetMs: 1, uncertaintyMs: 1 }),
    ],
  }), { code: 'INVALID_ARGUMENT' });
  assert.throws(() => normalizeEvidence({ ...input, observations: [input.observations[0], input.observations[0]] }), { code: 'INVALID_ARGUMENT' });
  assert.throws(() => normalizeEvidence({ ...input, observations: [{ ...input.observations[0], endMs: -100 }] }), { code: 'INVALID_ARGUMENT' });
});

test('Versioned rules resolve evidence and distinguish task overlap from causal verification', () => {
  const run = { runId: 'run-fixture', status: 'completed', durationMs: 500 };
  const evidence = responsiveness(run.runId);
  const report = analyze(run, evidence);
  assert.deepEqual(report, analyze(run, evidence));
  assert.equal(report.metrics['interaction.duration.median'].value, 240);
  assert.equal(report.metrics['interaction.duration.median'].sampleCount, 1);
  assert.equal(report.metrics['runtime.pageError.count'].status, 'unavailable');
  assert.equal(report.findings.find(item => item.ruleId === 'responsiveness.input-delay-dominant').assessment, 'observed');
  const overlap = report.findings.find(item => item.ruleId === 'responsiveness.main-thread-overlap');
  assert.equal(overlap.assessment, 'candidate');
  assert.equal(overlap.evidence.length, 4);
  const sourceIds = new Set(evidence.observations.map(item => item.id));
  assert.ok(report.findings.flatMap(item => item.evidence).every(ref => ref.artifactId === evidence.artifactId && sourceIds.has(ref.observationId)));
  assert.equal(report.findings.some(item => item.assessment === 'verified'), false);
  assert.equal(queryEvidence(evidence, 'tasks.overlap').rows[0].overlapMs, 120);
  assert.equal(intervalUnionMs([[1, 4], [2, 6], [6, 9], [10, 11]]), 9);
  const missingClock = analyze(run, responsiveness(run.runId, 'unverified'));
  assert.equal(missingClock.rules.find(item => item.ruleId === 'responsiveness.main-thread-overlap').outcome, 'inconclusive');
  assert.equal(missingClock.findings.some(item => item.ruleId === 'responsiveness.main-thread-overlap'), false);
});

test('A measured handler phase is retained when a grouped event ties its rounded duration', () => {
  const run = { runId: 'run-phase', status: 'completed' };
  const timing = (key, metrics) => observation(run.runId, 'event-timing', 'interaction', key, {
    startMs: 100, endMs: 300, metrics, data: { interactionId: 7 },
  });
  const wait = timing('wait', deriveInteraction(100, 260, 261, 200));
  const busy = timing('busy', deriveInteraction(100, 100, 220, 200));
  const evidence = normalizeEvidence({
    runId: run.runId, observations: [wait, busy], coverage: [coverage('event-timing')], clocks: [clock()],
  });
  const report = analyze(run, evidence);
  assert.equal(report.metrics['interaction.inputDelay.median'].value, 160);
  assert.equal(report.findings.find(item => item.ruleId === 'responsiveness.processing-dominant').evidence[0].observationId, busy.id);
  assert.equal(report.findings.find(item => item.ruleId === 'responsiveness.input-delay-dominant').evidence[0].observationId, wait.id);
});

test('Network and runtime rules require their own measured evidence', () => {
  const run = { runId: 'run-network', status: 'completed', durationMs: 600 };
  const evidence = normalizeEvidence({
    runId: run.runId, clocks: [clock()], coverage: [coverage('network'), coverage('runtime')],
    observations: [
      observation(run.runId, 'network', 'network', 0, {
        startMs: 1, endMs: 500, data: { statusCode: 500 },
        metrics: { duration: measured(499, 'ms', 'network-monotonic') },
      }),
      observation(run.runId, 'runtime', 'console-error', 0, { data: { uncaught: false } }),
    ],
  });
  const report = analyze(run, evidence);
  assert.deepEqual(report.findings.map(item => item.ruleId), ['network.http-error', 'network.slow-request']);
  assert.equal(report.metrics['runtime.pageError.count'].value, 0);
  assert.equal(report.metrics['network.httpError.count'].value, 1);
  assert.equal(report.metrics['network.duration.max'].value, 499);
});

test('Query cursor is bounded and scoped to the immutable query and run', () => {
  const evidence = responsiveness('run-fixture');
  const first = queryEvidence(evidence, 'timeline.window', {}, { limit: 1 });
  assert.equal(first.rows.length, 1);
  assert.equal(first.estimatedCount, 4);
  assert.equal(first.truncated, true);
  const next = queryEvidence(evidence, 'timeline.window', {}, { limit: 1, cursor: first.nextCursor });
  assert.notEqual(first.rows[0].id, next.rows[0].id);
  assert.throws(() => queryEvidence(evidence, 'layout.events', {}, { cursor: first.nextCursor }), { code: 'INVALID_ARGUMENT' });
  assert.throws(() => queryEvidence(evidence, 'timeline.window', { windowStartMs: 0, windowEndMs: 120001 }), { code: 'INVALID_ARGUMENT' });
});

test('synthetic reports preserve original operation IDs and app measurement semantics', async () => {
  const file = new URL('../../../test/fixtures/operation-reports.json', import.meta.url);
  const golden = JSON.parse(await readFile(new URL('../../../test/fixtures/legacy-evidence-v1-golden.json', import.meta.url), 'utf8'));
  const initial = await readFile(file, 'utf8');
  const { reports } = JSON.parse(initial);
  const products = reports.map((report, index) => {
    const first = importOperationReport(report);
    const second = importOperationReport(report);
    const expected = golden.cases[index];
    const id = `run-${expected.caseId}`;
    const result = importLegacySnapshot(id, first.snapshot, first);
    assert.deepEqual(result, importLegacySnapshot(id, second.snapshot, second));
    assert.equal(semanticHash(result), expected.evidenceHash);
    assert.equal(analyze({ runId: id, status: report.outcome }, result).semanticHash, expected.reportHash);
    const operation = result.observations.find(item => item.kind === 'app-operation');
    assert.equal(operation.data.originalOperationId, report.operationId);
    assert.equal(operation.data.state, report.outcome);
    assert.equal(result.clocks[0].timeOrigin, report.clock.timeOrigin);
    assert.equal(result.clocks[0].status, 'unverified');
    assert.equal(queryEvidence(result, 'app.operations').rows.length, 1);
    return operation;
  });
  assert.equal(products[0].metrics['worker.output'].status, 'measured');
  assert.equal(products[1].metrics['worker.output'].status, 'unavailable');
  assert.equal(products[2].metrics['worker.output'].status, 'not-applicable');
  assert.equal(await readFile(file, 'utf8'), initial);
});

const environment = {
  browserVersion: '1', backendVersion: '1', backendSchemaHash: 'abc', os: 'test', arch: 'x64',
  hardware: 'machine', headless: true, viewport: { width: 800, height: 600 }, reset: 'warm', captureMode: 'standard',
};
const makeRuns = (variant, values) => values.map((value, i) => {
  const runId = `run-${variant}-${i}`;
  return {
    manifest: {
      runId, status: 'completed', scenarioHash: 'same-scenario', revision: variant, environment: { ...environment },
      assertions: [{ id: 'a1', status: 'pass' }], steps: [{ id: 's1', status: 'pass' }],
    },
    report: { runId, metrics: { 'network.max': measured(value, 'ms', 'fixture-maximum'), 'errors.count': measured(0, 'count', 'fixture-count') } },
  };
});

test('Comparison preserves measured attempts, zero baseline and functional verdicts', () => {
  const baseline = makeRuns('before', [100, 102, 99, 101, 100]);
  const current = makeRuns('after', [50, 49, 51, 53, 50]);
  const comparison = compare(baseline, current);
  const criteria = {
    metrics: [
      { metricId: 'network.max', operator: 'decreaseByAtLeast', value: 0.3, unit: 'ratio' },
      { metricId: 'errors.count', operator: 'lte', value: 0, unit: 'count' },
    ],
  };
  const intervention = { description: 'fixture', baselineRevision: 'before', currentRevision: 'after' };
  assert.equal(comparison.metrics['errors.count'].relativeDelta.status, 'unavailable');
  assert.equal(comparison.counts.baseline.eligibleCompleted, 5);
  assert.equal(verify(comparison, criteria).status, 'pass');
  assert.equal(verify(comparison, criteria, intervention).status, 'inconclusive');
  assert.equal(verify(comparison, criteria, intervention).intervention.revisionsMatch, false);
  current[0].manifest.environment.os = 'other';
  assert.equal(verify(compare(baseline, current), criteria).status, 'inconclusive');
  current[0].manifest.assertions[0].status = 'fail';
  assert.equal(verify(compare(baseline, current), criteria).status, 'fail');
});

test('Cancelled and partial attempts are retained without distorting eligible completion counts', () => {
  const baseline = makeRuns('before', [100, 101, 102, 103, 104, 0]);
  const current = makeRuns('after', [48, 49, 50, 51, 52]);
  baseline[5].manifest.status = 'cancelled';
  const cancellation = compare(baseline, current);
  assert.equal(cancellation.counts.baseline.attempted, 6);
  assert.equal(cancellation.counts.baseline.cancelled, 1);
  assert.equal(cancellation.counts.baseline.eligibleCompleted, 5);
  const evaluated = verify(cancellation, {});
  assert.equal(evaluated.results.find(item => item.criterion === 'minSuccessfulRunsPerVariant').status, 'pass');
  assert.equal(evaluated.status, 'inconclusive');
  current.forEach(entry => { entry.manifest.status = 'partial'; });
  const partial = compare(baseline.slice(0, 5), current);
  assert.equal(partial.counts.current.eligibleCompleted, 0);
  assert.equal(partial.metrics['network.max'].current.attempts.length, 5);
  assert.equal(partial.metrics['network.max'].current.n, 0);
  assert.equal(verify(partial, {}).status, 'inconclusive');
});

async function temporary(t, options) {
  const path = await mkdtemp(join(tmpdir(), 'debugger-evidence-'));
  const store = await ArtifactStore.open(path, options);
  t.after(async () => {
    await store.close();
    await rm(path, { recursive: true, force: true });
  });
  return { path, store };
}

test('Store finalizes immutable hash-checked runs and exports only sanitized records by default', async t => {
  const { path, store } = await temporary(t);
  const canary = 'secret-canary-9fc49';
  const scenario = await store.saveScenario({ steps: [{ action: 'fill', value: canary }] });
  const { runId, tracePath } = await store.beginRun({ ...scenario, revision: canary });
  const trace = gzipSync(JSON.stringify({ raw: canary }));
  await writeFile(tracePath, trace);
  const evidence = normalizeEvidence({
    runId, coverage: [coverage('runtime')], clocks: [clock()],
    observations: [observation(runId, 'runtime', 'console-error', 0, {
      label: canary, data: { uncaught: true, message: canary }, metrics: { duration: missing('ms', 'Not recorded') },
    })],
  });
  const run = await store.finalizeRun(runId, { status: 'completed', evidence, assertions: [{ id: canary, status: 'pass', reason: canary }] });
  assert.equal(run.artifacts.length, 2);
  assert.equal(await store.tracePath(runId), tracePath);
  assert.strictEqual((await store.index()).runs[0].runId, runId);
  const report = analyze(run, await store.getEvidence(runId));
  const { reportId } = await store.saveReport(runId, report);
  assert.deepEqual(await store.getReport(runId, reportId), report);
  assert.match(reportId, /^report-/);
  assert.equal((await store.inspect(runId, report.findings[0].id)).finding.id, report.findings[0].id);
  assert.doesNotMatch(canonicalJson(publicManifest(run)), new RegExp(canary));
  const inspected = await store.inspect(runId, evidence.observations[0].id);
  assert.doesNotMatch(canonicalJson(inspected), new RegExp(canary));
  const { artifactId } = await store.exportRuns([runId]);
  const output = join(path, 'exports', artifactId);
  assert.deepEqual((await readdir(output)).sort(), ['bundle.json', `${runId}.json`]);
  assert.doesNotMatch(await readFile(join(output, `${runId}.json`), 'utf8'), new RegExp(canary));
  await assert.rejects(() => store.exportRuns([runId], { includeRaw: true }), { code: 'UNSUPPORTED_CAPABILITY' });
  await assert.rejects(() => store.finalizeRun(runId, { status: 'completed' }), { code: 'CONFLICT' });
  await assert.rejects(() => store.getRun('../outside'), { code: 'INVALID_ARGUMENT' });
  await writeFile(join(path, 'runs', runId, 'normalized.json'), '{}');
  await assert.rejects(() => store.getEvidence(runId), { code: 'UNSAFE_ARTIFACT' });
});

test('Store enforces writer ownership, supports offline reads and recovers interrupted manifests', async t => {
  const { path, store } = await temporary(t);
  const { runId } = await store.beginRun({ scenarioHash: 'incomplete-fixture' });
  await assert.rejects(() => ArtifactStore.open(path), { code: 'BUSY' });
  const reader = await ArtifactStore.open(path, { readOnly: true });
  await assert.rejects(() => reader.getRun(runId), { code: 'RUN_NOT_FOUND' });
  assert.throws(() => reader.beginRun({}), { code: 'UNSUPPORTED_CAPABILITY' });
  await store.close();
  const recover = await ArtifactStore.open(path);
  try {
    assert.equal((await recover.getRun(runId)).status, 'interrupted');
    assert.equal((await reader.index()).total, 1);
  } finally {
    await recover.close();
  }
});

test('Store bounds quota and refuses redirected store subdirectories', async t => {
  const { path, store } = await temporary(t, { quotaBytes: 240 });
  await assert.rejects(() => store.beginRun({}), { code: 'LIMIT_EXCEEDED' });
  await store.close();
  const external = join(path, 'external');
  await mkdir(external);
  await rm(join(path, 'runs'), { recursive: true });
  await symlink(external, join(path, 'runs'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(() => ArtifactStore.open(path), { code: 'UNSAFE_ARTIFACT' });
});
