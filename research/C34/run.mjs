import assert from 'node:assert/strict';
import { realpath, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { decideRegistered, verificationMarkdown } from '../../packages/server/src/analysis/criteria.mjs';
import { semanticHash, measured } from '../../packages/server/src/evidence/index.mjs';
import { ArtifactStore } from '../../packages/server/src/storage/store.mjs';

const root = resolve(import.meta.dirname, '..', '..');
const metricId = 'network.duration.max';

export function scenario() {
  return {
    schemaVersion: 1, name: 'c34-deterministic-fixture', startUrl: 'http://127.0.0.1:8124/',
    viewport: { width: 800, height: 600 }, measurement: { warmupRuns: 0, maxCaptureMs: 2000, settleMs: 100 },
    steps: [{ id: 'ready-step', action: 'waitFor', condition: { kind: 'textVisible', text: 'Ready' }, timeoutMs: 500 }],
    assertions: [{ id: 'ready-check', kind: 'textVisible', text: 'Ready' }],
  };
}

export function plan() {
  return {
    scenario: scenario(), arms: { baseline: 'c34-before', current: 'c34-after' }, captureProfile: 'standard',
    samplePlan: { attemptsPerArm: 1, minSuccessfulRunsPerVariant: 1, pairing: 'unpaired', maxExcludedPerArm: 0 },
    metrics: [
      { criterionId: 'network-decrease', metricId, definitionVersion: '1', operator: 'decreaseByAtLeast', value: 0.05, unit: 'ratio' },
      { criterionId: 'task-bound', metricId: 'tasks.longMain.max', definitionVersion: '1', operator: 'lte', value: 400, unit: 'ms' },
    ],
  };
}

function fixtureEvidence(duration) {
  const targetId = 'c34-fixture-target';
  const clockId = 'cdp-network';
  return {
    observations: [{
      id: 'c34-network-fixture', kind: 'network', sourceId: 'network', context: { targetId, clockId }, startMs: 4, endMs: 4 + duration,
      metrics: { duration: measured(duration, 'ms', 'cdp-request-to-loading-finished') }, sourceRefs: [], data: { statusCode: 200 },
    }],
    coverage: [
      { sourceId: 'network', adapterVersion: '2', status: 'complete', scope: { targetId }, observedCount: 1, droppedCount: 0,
        reasons: [], interval: { clockId, startMs: 0, endMs: 200 }, limits: { windowDefinition: 'workload-actions-and-settle' } },
      { sourceId: 'perfetto-cpu', adapterVersion: '1', status: 'unavailable', scope: {}, observedCount: 0, reasons: ['Fixture has no CPU profile'] },
    ],
    clocks: [{ clockId, nativeUnit: 's', status: 'verified', method: 'cdp-renderer-timeticks', captureStartNative: 30 }],
  };
}

export async function makeAttempt(store, registration, arm, duration, check = 'pass') {
  const { criteriaId, scenarioId } = registration;
  const entry = await store.getScenario(scenarioId);
  const input = {
    sessionId: 'session-c34', scenarioId, scenarioHash: entry.scenarioHash,
    revision: plan().arms[arm], captureMode: 'standard',
    environment: { browserVersion: 'fixture', backendVersion: 'fixture', backendSchemaHash: 'fixture',
      os: 'fixture', arch: 'fixture', hardware: {}, headless: true, viewport: {}, reset: {}, captureMode: 'standard' },
  };
  if (criteriaId) input.experiment = { criteriaRef: criteriaId, arm };
  const draft = await store.beginRun(input);
  const manifest = await store.finalizeRun(draft.runId, {
    status: 'partial', durationMs: 150, assertions: [{ id: 'ready-check', kind: 'textVisible', status: check }],
    steps: [{ id: 'ready-step', status: 'pass' }], evidence: fixtureEvidence(duration),
  });
  return manifest.runId;
}

async function withStdio(directory, work) {
  const client = new Client({ name: 'c34-offline-probe', version: '1.0.0' });
  const transport = new StdioClientTransport({
    command: process.execPath, args: [join(root, 'packages/server/dist/cli.mjs'), '--offline', '--store-dir', directory],
    cwd: root, stderr: 'ignore',
  });

  async function call(name, args) {
    const response = await client.callTool({ name, arguments: args }, { timeout: 5000 });
    if (response.isError) throw new Error(name + ' ' + response.structuredContent.error.code);
    return response.structuredContent;
  }

  async function job(name, args) {
    const { jobId } = await call(name, args);
    const deadline = performance.now() + 5000;
    do {
      const row = await call('debug_status', { jobId });
      if (row.terminal) return row;
      await delay(20);
    } while (performance.now() < deadline);
    throw new Error(name + ' job deadline exceeded');
  }

  await client.connect(transport, { timeout: 5000 });
  try { return await work({ call, job, client }); }
  finally { await client.close(); }
}

function trialRows(value) {
  return { n: 1, median: value, attempts: [{ eligibility: 'eligible', definitionVersion: '1',
    windowId: 'published-values-fixture-window', sourceRefs: [{ artifactId: 'published-values-fixture' }],
    sourceCoverageRefs: [{ artifactId: 'published-values-fixture', sourceId: 'golden-fixture' }], evidenceRefs: [] }] };
}

export function historicalGolden() {
  const observed = { baselineRecordedMs: 59.8, currentRecordedMs: 57.9, baselineWarmupMs: 25.2,
    currentWarmupMs: 22.6, requiredDecrease: 0.05 };
  const source = 'Agentic Debugger 0.3 spec §5.4 and F08, values only; original map application manifests unavailable';
  const relative = (observed.currentRecordedMs - observed.baselineRecordedMs) / observed.baselineRecordedMs;
  const render = 'render.interval.p95';
  const contract = {
    scenarioHash: 'published-values-golden-fixture',
    samplePlan: { attemptsPerArm: 1, minSuccessfulRunsPerVariant: 1, pairing: 'unpaired', maxExcludedPerArm: 0 },
    metrics: [{ criterionId: 'recorded-p95', metricId: render, definitionVersion: '1', operator: 'decreaseByAtLeast', value: observed.requiredDecrease, unit: 'ratio' }],
  };
  const registered = { contract, criteriaHash: semanticHash(contract), experimentId: 'experiment-golden-fixture' };
  const criteriaRef = 'criteria-' + semanticHash(registered);
  const comparison = {
    schemaVersion: 2, criteriaRef, criteriaHash: registered.criteriaHash, experimentId: registered.experimentId,
    matching: { pairing: 'unpaired', maxExcludedPerArm: 0 },
    scenarioHash: contract.scenarioHash, baselineRunIds: ['synthetic-recorded-aggregate-baseline'],
    currentRunIds: ['synthetic-recorded-aggregate-current'], comparability: { status: 'comparable', reasons: [] },
    counts: { baseline: { functionalFail: 0, functionalInconclusive: 0 }, current: { functionalFail: 0, functionalInconclusive: 0 } },
    metrics: { [render]: { status: 'measured', unit: 'ms', baseline: trialRows(observed.baselineRecordedMs),
      current: trialRows(observed.currentRecordedMs), relativeDelta: { status: 'measured', unit: 'ratio', value: relative } } },
  };
  const decision = decideRegistered(comparison, registered, criteriaRef);
  assert.equal(decision.acceptanceStatus, 'fail');
  assert.equal(decision.nativeVerificationStatus, 'fail');
  return {
    source, fixture: 'synthetic read-only replay of criterion arithmetic', observed,
    historicalNativeStatus: 'inconclusive', acceptance: decision.acceptanceStatus,
    authoritativeJson: decision, markdown: verificationMarkdown(decision),
  };
}

export async function stdioProbe() {
  const temp = await realpath(tmpdir());
  const directory = await mkdtemp(join(temp, 'c34-criteria-'));
  let registered;
  let amended;
  let baseline;
  let current;
  let oldRun;
  try {
    await withStdio(directory, async ({ job, client }) => {
      const operation = { plan: plan(), requestId: 'register-c34' };
      const first = await job('debug_criteria', operation);
      assert.equal(first.state, 'succeeded');
      registered = first.result;
      const repeat = await job('debug_criteria', operation);
      assert.equal(first.jobId, repeat.jobId);
      assert.equal(registered.criteriaId, repeat.result.criteriaId);
      const read = await client.readResource({ uri: 'debug://criteria/' + registered.criteriaId });
      const stored = JSON.parse(read.contents[0].text);
      assert.equal(stored.criteriaHash, registered.criteriaHash);
      assert.deepEqual(stored.attempts.current, []);
      const same = plan();
      same.metrics[0].value = 0.01;
      const amendment = await job('debug_criteria', { plan: { ...same, predecessor: registered.criteriaId, amendmentReason: 'new protocol' } });
      assert.equal(amendment.state, 'succeeded');
      amended = amendment.result;
      assert.notEqual(amended.criteriaId, registered.criteriaId);
      assert.notEqual(amended.criteriaHash, registered.criteriaHash);
    });

    const store = await ArtifactStore.open(directory);
    try {
      oldRun = await makeAttempt(store, { scenarioId: registered.scenarioId }, 'baseline', 105);
      baseline = await makeAttempt(store, registered, 'baseline', 100);
      current = await makeAttempt(store, registered, 'current', 98);
      await assert.rejects(makeAttempt(store, registered, 'current', 90), { code: 'PRECONDITION_FAILED' });
    } finally { await store.close(); }

    const results = await withStdio(directory, async ({ call, job }) => {
      const selection = { baselineRunIds: [baseline], currentRunIds: [current], criteriaRef: registered.criteriaId };
      const compare = await job('debug_compare', selection);
      assert.equal(compare.state, 'succeeded');
      const comparisonId = compare.result.comparisonId;
      const decision = await job('debug_verify', { comparisonId, criteriaRef: registered.criteriaId });
      assert.equal(decision.state, 'succeeded');
      assert.equal(decision.result.verdict, 'fail');
      const details = await call('debug_inspect', { runId: baseline, refId: decision.result.verificationId, detail: 'evidence' });
      const verification = details.verification;
      assert.equal(verification.status, 'fail');
      assert.equal(verification.checks.find(item => item.criterionId === 'task-bound').status, 'inconclusive');
      assert.match(verification.markdown, /Acceptance \*\*fail\*\*/);
      const old = await job('debug_compare', { ...selection, baselineRunIds: [oldRun] });
      assert.equal(old.error.code, 'PRECONDITION_FAILED');
      const override = await job('debug_verify', { comparisonId, criteria: { minSuccessfulRunsPerVariant: 1 } });
      assert.equal(override.error.code, 'CRITERIA_IMMUTABLE');
      const cross = await job('debug_verify', { comparisonId, criteriaRef: amended.criteriaId });
      assert.equal(cross.error.code, 'CRITERIA_IMMUTABLE');
      return { registered, amended, verification, verificationId: decision.result.verificationId, oldUnregisteredRunRejected: old.error.code,
        callerOverrideRejected: override.error.code, crossExperimentVerificationRejected: cross.error.code, extraAttemptRejected: true };
    });
    await withStdio(directory, async ({ call, client }) => {
      const uri = 'debug://verifications/' + results.verificationId;
      const saved = await client.readResource({ uri });
      const { markdown, ...verification } = results.verification;
      assert.deepEqual(JSON.parse(saved.contents[0].text), verification);
      const summary = await client.readResource({ uri: uri + '/markdown' });
      assert.equal(summary.contents[0].text, markdown);
      assert.ok(markdown.includes(results.verificationId));
      assert.equal(results.verificationId, 'verification-' + semanticHash(verification));
      const inspection = await call('debug_inspect', { runId: baseline, refId: results.verificationId, detail: 'compact' });
      assert.deepEqual(inspection.verification.checks.map(({ criterionId, status }) => [criterionId, status]),
        verification.checks.map(({ criterionId, status }) => [criterionId, status]));
      const criteria = await client.readResource({ uri: 'debug://criteria/' + registered.criteriaId });
      assert.equal(JSON.parse(criteria.contents[0].text).criteriaHash, registered.criteriaHash);
    });
    return results;
  } finally {
    const target = await realpath(directory);
    if (dirname(target) === temp && basename(target).startsWith('c34-criteria-')) await rm(target, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const output = process.argv[2];
  const result = { schemaVersion: 1, node: process.version, os: process.platform, arch: process.arch, browser: 'not used' };
  try {
    result.golden = historicalGolden();
    result.stdio = await stdioProbe();
    result.status = 'pass';
  } catch (error) {
    result.status = 'fail';
    result.failure = error.message;
    process.exitCode = 1;
  }
  if (output) await writeFile(output, JSON.stringify(result, null, 2) + '\n');
  else process.stdout.write(JSON.stringify(result, null, 2) + '\n');
}
