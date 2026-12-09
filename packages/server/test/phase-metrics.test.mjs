import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { assessRunMetrics, compare } from '../src/analysis/comparison.mjs';
import { cpuCaptureProfile, normalizeCpuProfile } from '../src/cpu-profile.mjs';
import { identifyBuild } from '../src/evidence/build-identity.mjs';
import { normalizeEvidence, semanticHash } from '../src/evidence/index.mjs';
import { executePhases, phaseEvidence, queryPhases } from '../src/phase-metrics.mjs';
import { scenarioSchema } from '../src/scenario.mjs';
import { ArtifactStore } from '../src/storage/store.mjs';

const metricId = 'phase.load.duration.median';
const scenario = scenarioSchema.parse({
  schemaVersion: 2, name: 'iteration-fixture', startUrl: 'http://localhost:3000', repeat: 10,
  steps: ['load', 'interact', 'unload'].flatMap(id => [1, 2].map(n => ({
    id: id + n, action: 'pressKey', key: 'Enter',
  }))),
  phases: ['load', 'interact', 'unload'].map(id => ({
    id, kind: 'workload', stepIds: [id + '1', id + '2'],
  })),
  assertions: [{ id: 'check', kind: 'noPageErrors' }],
});

async function fixture(runId, { scenario: input = scenario, interrupt, failedStep = false, failedAssertion = false } = {}) {
  let clock = 700; // Reset and setup precede the run-relative clock origin.
  let index = 0;
  const controller = new AbortController();
  const outcomes = { steps: [], assertions: [], windows: [] };
  const expected = [];
  const execute = executePhases(input, {
    outcomes, now: () => clock, signal: controller.signal,
    beforeStep() { clock += 50; }, // Independent observer/checkpoint clock contribution.
    async runStep(step) {
      const duration = index + 1;
      const start = clock - 700;
      clock += duration;
      if (++index === 8 && interrupt) {
        controller.abort(Object.assign(new Error(interrupt), { code: interrupt }));
        controller.signal.throwIfAborted();
      }
      if (index === 8 && failedStep) return { id: step.id, status: 'fail' };
      expected.push({ stepId: step.id, iteration: Math.ceil(index / 6), durationMs: duration, startMs: start, endMs: clock - 700 });
      return { id: step.id, status: 'pass' };
    },
    async runAssertions() {
      clock += 17;
      outcomes.assertions.push({ id: 'check', status: failedAssertion ? 'fail' : 'pass' });
    },
  });
  if (interrupt) await assert.rejects(execute, { code: interrupt });
  else await execute;
  clock += 1000; // Polling and finalization follow the measured window.
  const source = phaseEvidence(runId, input, outcomes.windows);
  source.coverage.push({ sourceId: 'network', adapterVersion: '3', status: 'partial', scope: {},
    observedCount: 0, pendingCount: 1, reasons: ['NETWORK_IN_FLIGHT_AT_WINDOW_END'] });
  const evidence = normalizeEvidence({ runId, ...source });
  const manifest = {
    runId, scenarioHash: semanticHash(input), status: interrupt === 'CANCELLED' ? 'cancelled'
      : interrupt || failedStep || failedAssertion ? 'failed' : 'partial',
    artifacts: [{ id: evidence.artifactId, kind: 'evidence' }],
    steps: outcomes.steps, assertions: outcomes.assertions, captureMode: 'baseline',
  };
  return { manifest, evidence, expected, source };
}

test('ten iterations expose all 60 steps and independent phase and cycle aggregates', async () => {
  const { evidence, expected } = await fixture('run-phases');
  const actual = [];
  let cursor;
  do {
    const page = queryPhases(evidence, { level: 'step' }, { limit: 7, cursor });
    actual.push(...page.rows);
    cursor = page.nextCursor;
    if (cursor) assert.throws(() => queryPhases(evidence, { level: 'cycle' }, { cursor }), { code: 'INVALID_ARGUMENT' });
  } while (cursor);
  assert.equal(actual.length, 60);
  assert.deepEqual(actual.map(({ stepId, iteration, durationMs, startMs, endMs }) =>
    ({ stepId, iteration, durationMs, startMs, endMs })), expected);
  assert.ok(actual.every(row => row.status === 'pass' && row.evidenceRef.observationId));
  const load = queryPhases(evidence, { level: 'phase', phaseId: 'load' });
  assert.deepEqual(load.phaseSummary, {
    count: 10, medianMs: 57, p95Ms: 111, maxMs: 111, firstMs: 3, lastMs: 111,
    lastMinusFirstMs: 108, slopeMsPerIteration: 12,
  });
  const cycles = queryPhases(evidence, { level: 'cycle' });
  assert.deepEqual(cycles.rows.map(row => row.durationMs), Array.from({ length: 10 }, (_, i) => 21 + i * 36));
  assert.equal(queryPhases(evidence, { level: 'scenario' }).rows[0].durationMs, 4847);
  const readiness = structuredClone(scenario);
  readiness.phases[1].kind = 'readiness';
  const excluded = await fixture('run-readiness', { scenario: scenarioSchema.parse(readiness) });
  assert.equal(queryPhases(excluded.evidence, { level: 'cycle' }).rows[0].durationMs, 14);
});

test('phase verification accepts live monotonic clocks and previously captured nonzero origins', async () => {
  let time = 700;
  const outcomes = { steps: [], assertions: [], windows: [] };
  const root = await executePhases(scenario, {
    outcomes, now: () => time++,
    async runStep({ id }) { return { id, status: 'pass' }; },
    async runAssertions(assertions) { assertions.push({ id: 'check', status: 'pass' }); },
  });
  assert.equal(root.startMs, 0);
  const run = await fixture('run-phases-old-clock');
  const offset = 0.025;
  for (const row of run.source.observations) {
    row.startMs += offset;
    row.endMs += offset;
  }
  run.source.coverage[0].interval.startMs += offset;
  run.source.coverage[0].interval.endMs += offset;
  run.evidence = normalizeEvidence({ runId: run.manifest.runId, ...run.source });
  const metrics = assessRunMetrics(run, [metricId, 'scenario.duration']);
  assert.equal(metrics[metricId].value, 57);
  assert.equal(metrics['scenario.duration'].value, 4847);
});

test('missing and duplicate assignments, incompatible cycles and partial outcomes are guarded', async () => {
  for (const stepIds of [['load1'], ['load1', 'load1'], ['load1', 'missing']]) {
    const changed = structuredClone(scenario);
    changed.phases[0].stepIds = stepIds;
    assert.equal(scenarioSchema.safeParse(changed).success, false);
  }
  for (const interrupt of ['CANCELLED', 'TIMEOUT']) {
    const run = await fixture('run-' + interrupt, { interrupt });
    const steps = queryPhases(run.evidence, {});
    assert.equal(steps.coverageStatus, 'partial');
    assert.equal(steps.phaseSummary.count, 7);
    assert.equal(steps.rows.at(-1).status, 'interrupted');
    assert.equal(steps.rows.at(-1).durationMs, undefined);
    assert.equal(assessRunMetrics(run, [metricId])[metricId].value, undefined);
  }
  const failedStep = await fixture('run-step', { failedStep: true });
  assert.equal(queryPhases(failedStep.evidence, {}).rows.at(-1).status, 'fail');
  assert.equal(queryPhases(failedStep.evidence, {}).phaseSummary.count, 7);
  const failed = await fixture('run-assertion', { failedAssertion: true });
  assert.equal(assessRunMetrics(failed, [metricId])[metricId].reasons[0], 'WORKLOAD_OR_ASSERTION_FAILED');
  const control = await fixture('run-control');
  const differentOrder = structuredClone(scenario.phases);
  differentOrder[0].stepIds.reverse();
  const wrongPhasePlan = assessRunMetrics({ ...control, phasePlan: {
    definitionVersion: '1', repeat: scenario.repeat, phases: differentOrder,
  } }, [metricId])[metricId];
  assert.deepEqual(wrongPhasePlan.reasons, ['SCENARIO_WINDOW_UNVERIFIED']);
  const median = assessRunMetrics(control, [metricId])[metricId];
  assert.equal(median.eligibility, 'eligible');
  assert.equal(median.sampleCount, 10);
  assert.deepEqual(median.evidenceRefs.map(ref => control.evidence.observations.find(row =>
    row.id === ref.observationId).metrics.duration.value), [51, 63]);
  const changed = structuredClone(scenario);
  changed.phases[0].stepIds.reverse();
  const variant = await fixture('run-changed', { scenario: scenarioSchema.parse(changed) });
  const comparison = compare([control], [variant], { schemaVersion: 2, metricIds: [metricId] });
  assert.ok(comparison.comparability.reasons.includes('Scenario hashes are missing or differ'));
  assert.equal(comparison.metrics[metricId].status, 'unavailable');
  const missing = structuredClone(control);
  missing.evidence.observations.pop();
  assert.equal(assessRunMetrics(missing, [metricId])[metricId].eligibility, 'ineligible');
});

async function mcp(directory, use) {
  const client = new Client({ name: 'phase-fixture', version: '1.0.0' });
  const cli = fileURLToPath(new URL('../dist/cli.mjs', import.meta.url));
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [cli, '--offline', '--store-dir', directory], stderr: 'ignore',
  }), { timeout: 5000 });
  async function call(name, args) {
    const response = await client.callTool({ name, arguments: args }, { timeout: 5000 });
    assert.ok(!response.isError, JSON.stringify(response.structuredContent));
    return response.structuredContent;
  }
  async function job(name, args) {
    const { jobId } = await call(name, args);
    const deadline = performance.now() + 5000;
    do {
      const status = await call('debug_status', { jobId });
      if (status.terminal) {
        assert.equal(status.state, 'succeeded', JSON.stringify(status.error));
        return status.result;
      }
      await delay(20);
    } while (performance.now() < deadline);
    assert.fail('MCP job exceeded fixture deadline');
  }
  try { return await use({ call, job }); }
  finally { await client.close(); }
}

function cpuFixture(arm) {
  const callFrame = (functionName, scriptId) => ({ functionName, scriptId, url: '', lineNumber: 0, columnNumber: 0 });
  const samples = Array.from({ length: 5000 }, (_, index) => index < (arm === 'baseline' ? 1000 : 700) ? 2 : 3);
  return {
    startTime: 1000, endTime: 5_001_000, samples, timeDeltas: samples.map(() => 1000),
    nodes: [
      { id: 1, callFrame: callFrame('(root)', '0'), children: [2, 3] },
      { id: 2, callFrame: callFrame('work', '1') },
      { id: 3, callFrame: callFrame('(idle)', '0') },
    ],
  };
}

async function verifyPhaseFixture(context, captureProfile) {
  const cpu = captureProfile === cpuCaptureProfile;
  const directory = await mkdtemp(join(tmpdir(), 'agentic-phase-test-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const arms = { baseline: 'fixture-baseline', current: 'fixture-current' };
  const pins = Object.fromEntries(Object.entries(arms).map(([arm, revision]) => [arm, identifyBuild(
    new URL(scenario.startUrl).origin, { revision, assetManifestSha256: semanticHash([arm, 'fixture assets']) },
  )]));
  const registered = await mcp(directory, async ({ call, job }) => {
    const { metricCatalog } = await call('debug_capabilities', {});
    assert.ok(metricCatalog.phaseStages.includes('workload'));
    assert.ok(metricCatalog.metrics.some(metric => metric.metricIdPattern && new RegExp(metric.metricIdPattern).test(metricId)));
    return job('debug_criteria', { plan: {
      scenario, arms, armBuildIds: { baseline: pins.baseline.buildId, current: pins.current.buildId }, captureProfile, samplePlan: { attemptsPerArm: 1, minSuccessfulRunsPerVariant: 1 },
      metrics: [
        { criterionId: 'load-median', metricId, definitionVersion: '1', operator: 'lte', value: 57, unit: 'ms' },
        { criterionId: 'full-scenario', metricId: 'scenario.duration', definitionVersion: '1', operator: 'lte', value: 4847, unit: 'ms' },
        ...(cpu ? [{ criterionId: 'cpu-reduction', metricId: 'cpu.sample.weight', definitionVersion: '1',
          operator: 'decreaseByAtLeast', value: 0.2, unit: 'ratio' }] : []),
      ],
    } });
  });

  const store = await ArtifactStore.open(directory);
  const runIds = {};
  try {
    const saved = await store.getScenario(registered.scenarioId);
    assert.deepEqual(saved.scenario, scenario);
    for (const [arm, revision] of Object.entries(arms)) {
      const { runId } = await store.beginRun({
        sessionId: 'session-phase-fixture', scenarioId: saved.scenarioId, scenarioHash: saved.scenarioHash,
        revision, buildPin: pins[arm], captureMode: captureProfile, experiment: { criteriaRef: registered.criteriaId, arm },
        environment: { browserVersion: 'fixture', backendVersion: 'fixture', backendSchemaHash: 'fixture',
          os: 'fixture', arch: 'fixture', hardware: {}, headless: true, viewport: {}, reset: {}, captureMode: captureProfile },
      });
      const { manifest, source } = await fixture(runId);
      const raw = cpu ? cpuFixture(arm) : undefined;
      if (raw) {
        const profile = normalizeCpuProfile(runId, raw, { targetId: 'target-fixture', isolateId: 'isolate-fixture',
          origin: new URL(scenario.startUrl).origin, stable: true });
        source.observations.push(...profile.observations);
        source.clocks.push(...profile.clocks);
        source.coverage.push(profile.coverage);
      }
      await store.finalizeRun(runId, { status: manifest.status, durationMs: 4847, cpuProfile: raw,
        steps: manifest.steps, assertions: manifest.assertions, evidence: source,
        buildObservation: { start: pins[arm].buildId, end: pins[arm].buildId } });
      runIds[arm] = runId;
    }
  } finally { await store.close(); }
  await mcp(directory, async ({ call, job }) => {
    const first = await call('debug_query', { runId: runIds.baseline, queryId: 'scenario.phases', limit: 2 });
    assert.equal(first.estimatedCount, 60);
    assert.equal(first.rows[0].stepId, 'load1');
    const next = await call('debug_query', { runId: runIds.baseline, queryId: 'scenario.phases', limit: 2, cursor: first.nextCursor });
    assert.equal(next.rows[0].stepId, 'interact1');

    const { comparisonId } = await job('debug_compare', {
      baselineRunIds: [runIds.baseline], currentRunIds: [runIds.current], criteriaRef: registered.criteriaId,
    });
    const { verdict, verificationId } = await job('debug_verify', { comparisonId, criteriaRef: registered.criteriaId });
    const { verification } = await call('debug_inspect', { runId: runIds.baseline, refId: verificationId });
    assert.equal(verdict, 'pass', JSON.stringify(verification.checks));
    assert.deepEqual(verification.checks.map(check => check.status), Array(cpu ? 5 : 4).fill('pass'));
    if (cpu) assert.equal(verification.checks.find(check => check.criterionId === 'cpu-reduction').observed, -0.3);
  });
}

test('MCP registers and verifies phase median and scenario duration on partial-network fixture runs',
  context => verifyPhaseFixture(context, 'baseline'));

test('MCP verifies registered CPU weight in a separate build-bound fixture series with pending network',
  context => verifyPhaseFixture(context, cpuCaptureProfile));
