import { assertSessionBuild } from './evidence/build-identity.mjs';
import { assertAttemptContract } from './analysis/criteria.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import { DebuggerError, errorEnvelope } from './errors.mjs';
import { semanticHash } from './evidence/index.mjs';
import { validateScenarioTargets } from './scenario.mjs';

const snapshot = (store, researchId) => store.research({ operation: 'read', researchId, limit: 1 });

function outcome(researchId, { state, revision }, label, runId) {
  return { researchId, campaignId: state.campaignId, checkpointRevision: revision, campaignStatus: label,
    ...(state.nextArm && { nextArm: state.nextArm }), ...(runId && { runIds: [runId] }),
    status: ['paused', 'interrupted'].includes(label) ? 'partial' : 'complete' };
}

async function failureContext(session, readinessStepId) {
  try {
    const page = await Promise.race([session.connection.page('summary'), delay(500)]);
    return { documentObserved: Boolean(page), navigationEpoch: page?.navigationEpoch, readinessStepId };
  } catch { return { documentObserved: false, readinessStepId }; }
}

async function reconcile(store, researchId, expectedRevision, pending, summary, session) {
  if (pending.kind !== 'step') return undefined;
  if (summary.experiment.pending) {
    if (pending.journalAttemptId !== summary.experiment.pending.attemptId) throw new DebuggerError('CONFLICT');
    await store.research({ operation: 'resume', researchId, expectedRevision,
      requestId: pending.actionId }, { session });
  }
  const { summary: { experiment: { lastReconciliation } } } = await snapshot(store, researchId);
  return lastReconciliation?.attemptId === pending.journalAttemptId ? lastReconciliation : undefined;
}

export async function executeCampaign(service, args, jobSignal, phase) {
  const store = service.store;
  const { researchId, expectedRevision } = args;
  if (args.operation === 'plan') {
    return outcome(researchId, await store.campaign(researchId, { ...args, type: 'plan' }), 'planned');
  }
  const { summary } = await snapshot(store, researchId);
  if (summary.revision !== expectedRevision) throw new DebuggerError('CONFLICT');
  const { campaign, experiment } = summary;
  if (!campaign || !experiment) throw new DebuggerError('PRECONDITION_FAILED');
  if (args.operation === 'resume') {
    if (!campaign.pending) throw new DebuggerError('PRECONDITION_FAILED');
    const evidence = await reconcile(store, researchId, expectedRevision, campaign.pending, summary);
    const final = await store.campaign(researchId, { type: 'finish', actionId: campaign.pending.actionId,
      usedUnits: campaign.pending.reservedUnits, outcome: 'interrupted', reason: 'CAPTURE_FAILED', runId: evidence?.runId });
    return outcome(researchId, final, 'interrupted', evidence?.runId);
  }

  const session = service.getSession(args.sessionId);
  const registered = await store.getCriteria(experiment.criteriaId);
  const { contract } = registered;
  const entry = await store.getScenario(contract.scenarioId);
  const { scenario } = entry;
  const arm = args.operation === 'step' ? campaign.nextArm : args.arm;
  assertAttemptContract(registered, { ...entry, revision: session.revision, captureMode: contract.captureProfile,
    buildPin: session.buildPin }, arm);
  assertSessionBuild(session, scenario, session.revision);
  validateScenarioTargets(scenario, session.connection.url(), service.config.allowOrigins);
  const ledger = await store.getCriteriaAttempts(experiment.criteriaId);
  const past = campaign.schedule.slice(0, campaign.completedSteps);
  if (['baseline', 'current'].some(candidate => ledger[candidate].length !== past.filter(item => item === candidate).length)) {
    throw new DebuggerError('PRECONDITION_FAILED');
  }

  const { browserVersion, backendVersion, headless } = session.connection.metadata;
  const environment = semanticHash([browserVersion, backendVersion, headless, scenario.viewport, scenario.reset,
    ...(session.buildPin ? [session.buildPin.buildId] : [])]);
  const started = await store.campaign(researchId, { type: 'start', expectedRevision, kind: args.operation,
    arm, environment, remediationId: args.remediationId });
  const signal = AbortSignal.any([jobSignal, AbortSignal.timeout(experiment.remainingWallMs)]);
  const { actionId } = started.data;
  const finish = fields => store.campaign(researchId, { type: 'finish', actionId, ...fields });

  if (args.operation === 'preflight') {
    phase('preflight');
    const readiness = scenario.steps.find(step => step.id === campaign.readinessStepId);
    let failure;
    try { await session.connection.preflight(scenario, readiness, signal); }
    catch (error) { failure = errorEnvelope(error).code; }
    const final = await finish(failure ? { outcome: 'failed', reason: failure, usedUnits: 1,
      diagnostic: await failureContext(session, campaign.readinessStepId) } : { outcome: 'passed', usedUnits: 1 });
    return outcome(researchId, final, failure || final.state.circuitOpen ? 'paused' : 'ready');
  }

  let usedUnits = 1;
  let reason;
  let run;
  await store.research({ operation: 'checkpoint', researchId, expectedRevision: started.revision, phase: 'attempt-started',
    arm, sessionId: session.id, requestId: actionId }, { session });
  try {
    run = await service.record(session, entry, contract.captureProfile, session.revision, signal, phase,
      { criteriaRef: experiment.criteriaId, arm }, () => { usedUnits++; });
  } catch (error) { reason = errorEnvelope(error).code; }
  const { summary: current } = await snapshot(store, researchId);
  const evidence = await reconcile(store, researchId, current.revision, started.data, current, session);
  const passed = evidence?.outcome === 'completed' && run?.steps.every(step => step.status === 'pass') &&
    run?.assertions.every(assertion => assertion.status === 'pass');
  const final = await finish({ outcome: passed ? 'passed' : evidence?.runId ? 'partial' : 'failed', usedUnits,
    reason: passed ? undefined : reason ?? 'CAPTURE_FAILED', runId: evidence?.runId });
  return outcome(researchId, final, passed ? final.state.nextArm ? 'recorded' : 'complete' : 'paused', evidence?.runId);
}
