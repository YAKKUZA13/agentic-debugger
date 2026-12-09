import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { registerCriteria } from '../../packages/server/src/analysis/criteria.mjs';
import { executeCampaign } from '../../packages/server/src/campaign-service.mjs';
import { ArtifactStore } from '../../packages/server/src/storage/store.mjs';

export async function campaignBudgetProbe(directory) {
  const store = await ArtifactStore.open(directory);
  try {
    const plan = { scenario: { schemaVersion: 1, name: 'campaign-budget-fixture',
      startUrl: 'http://127.0.0.1:4173/', steps: [{ id: 'ready', action: 'waitFor', condition: { kind: 'textVisible', text: 'Ready' } }],
      assertions: [{ id: 'no-errors', kind: 'noPageErrors' }], measurement: { warmupRuns: 1 } },
    arms: { baseline: 'base', current: 'proposed' }, captureProfile: 'standard', samplePlan: { attemptsPerArm: 1, minSuccessfulRunsPerVariant: 1 },
    metrics: [{ criterionId: 'target', metricId: 'network.duration.max', definitionVersion: '1', operator: 'decreaseByAtLeast', value: 0.05, unit: 'ratio' }] };
    const criteria = await registerCriteria(store, plan);
    const { researchId, revision } = await store.research({ operation: 'create', goal: 'Control a simulated repeated readiness timeout' });
    const attached = await store.research({ operation: 'registerExperiment', researchId, expectedRevision: revision, criteriaId: criteria.criteriaId });
    const committed = await store.campaign(researchId, { type: 'plan', expectedRevision: attached.revision,
      seed: 0, maxWorkUnits: 4, readinessStepId: 'ready' });
    let current = committed;
    const failures = [];

    async function preflight(arm, remediationId, simulatedTimeoutMs) {
      const start = await store.campaign(researchId, { type: 'start', expectedRevision: current.revision,
        kind: 'preflight', arm, environment: 'a'.repeat(64), remediationId });
      current = await store.campaign(researchId, { type: 'finish', actionId: start.data.actionId, usedUnits: 1,
        outcome: simulatedTimeoutMs ? 'failed' : 'passed', reason: simulatedTimeoutMs ? 'TIMEOUT' : undefined });
      if (simulatedTimeoutMs) failures.push({ arm, simulatedTimeoutMs, reason: 'TIMEOUT', circuitOpen: current.state.circuitOpen });
    }

    await preflight('baseline', undefined, 60000);
    await preflight('current', 'remediation-one', 90000);
    assert.equal(current.state.failureStreak, 2);
    assert.equal(current.state.circuitOpen, true);
    await assert.rejects(store.campaign(researchId, { type: 'start', expectedRevision: current.revision,
      kind: 'step', arm: current.state.nextArm, environment: 'a'.repeat(64) }), { code: 'CIRCUIT_OPEN' });
    await preflight('baseline', 'remediation-two');
    assert.equal(current.state.circuitOpen, true);
    await preflight('current', 'remediation-two');
    assert.equal(current.state.circuitOpen, false);
    await assert.rejects(store.campaign(researchId, { type: 'start', expectedRevision: current.revision,
      kind: 'step', arm: current.state.nextArm, environment: 'b'.repeat(64) }), { code: 'PRECONDITION_FAILED' });
    await assert.rejects(store.campaign(researchId, { type: 'start', expectedRevision: current.revision,
      kind: 'preflight', arm: 'current', environment: 'a'.repeat(64), remediationId: 'remediation-two' }), { code: 'CONFLICT' });
    await assert.rejects(store.campaign(researchId, { type: 'start', expectedRevision: current.revision,
      kind: 'step', arm: current.state.nextArm, environment: 'a'.repeat(64) }), { code: 'LIMIT_EXCEEDED' });
    assert.equal(current.state.consumedUnits, 4);
    assert.equal(current.state.completedSteps, 0);

    const second = await registerCriteria(store, { ...plan, scenario: { ...plan.scenario, name: 'campaign-interruption-fixture' } });
    const newResearch = await store.research({ operation: 'create', goal: 'Recover a pending campaign preflight' });
    const newId = newResearch.researchId;
    const secondAttached = await store.research({ operation: 'registerExperiment', researchId: newId,
      expectedRevision: newResearch.revision, criteriaId: second.criteriaId });
    const secondPlan = await store.campaign(newId, { type: 'plan', expectedRevision: secondAttached.revision,
      seed: 0, maxWorkUnits: 4, readinessStepId: 'ready' });
    const pending = await store.campaign(newId, { type: 'start', expectedRevision: secondPlan.revision, kind: 'preflight',
      arm: 'baseline', environment: 'a'.repeat(64) });
    const resumed = await executeCampaign({ store }, { operation: 'resume', researchId: newId, expectedRevision: pending.revision });
    const { summary: { campaign } } = await store.research({ operation: 'read', researchId: newId });
    assert.equal(resumed.campaignStatus, 'interrupted');
    assert.equal(campaign.circuitOpen, true);
    assert.equal(campaign.consumedUnits, 1);
    assert.equal(campaign.pending, undefined);
    return { schemaVersion: 1, method: 'synthetic deadline outcomes without real elapsed waits', failures,
      workUnitGuard: current.state.consumedUnits, environmentGuard: 'PRECONDITION_FAILED',
      duplicatePreflight: 'CONFLICT', exhausted: 'LIMIT_EXCEEDED', resumed, campaign };
  } finally { await store.close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const output = resolve(process.argv[2] ?? 'artifacts/AD-13');
  await mkdir(output, { recursive: true });
  const directory = await mkdtemp(join(output, 'simulation-'));
  const result = await campaignBudgetProbe(directory);
  await writeFile(join(directory, 'result.json'), `${JSON.stringify(result, null, 2)}\n`);
  console.log(join(directory, 'result.json'));
}
