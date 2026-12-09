import { phaseVersion } from '../phase-metrics.mjs';
import { metricDefinition, metricPlanIssue } from './metric-registry.mjs';
import { buildIdSchema } from '../evidence/build-identity.mjs';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { DebuggerError } from '../errors.mjs';
import { semanticHash } from '../evidence/index.mjs';
import { captureModes, tracePolicyFingerprint } from '../trace-capture.mjs';
import { identifier, scenarioSchema } from '../scenario.mjs';
import { evaluateExternalParity, parityCriterionSchema } from '../parity-attestation.mjs';
import { verify } from './comparison.mjs';

export const criteriaRefSchema = z.string().regex(/^criteria-[a-f0-9]{64}$/);
export const armSchema = z.enum(['baseline', 'current']);
const typedMetric = z.strictObject({
  criterionId: identifier, metricId: identifier, definitionVersion: identifier,
  operator: z.enum(['decreaseByAtLeast', 'increaseByAtMost', 'lte', 'gte']),
  value: z.number(), unit: z.enum(['ms', 'count', 'ratio', 'bytes', 'fps', 'hz']),
});

export const registrationSchema = z.strictObject({
  scenario: scenarioSchema,
  arms: z.strictObject({ baseline: z.string().min(1).max(128), current: z.string().min(1).max(128) }),
  armBuildIds: z.strictObject({ baseline: buildIdSchema, current: buildIdSchema }).optional(),
  captureProfile: z.enum(captureModes),
  samplePlan: z.strictObject({
    attemptsPerArm: z.int().min(1).max(20),
    minSuccessfulRunsPerVariant: z.int().min(1).max(20),
    pairing: z.enum(['unpaired', 'ordered-pairs']).default('unpaired'),
    maxExcludedPerArm: z.int().min(0).max(19).default(0),
  }),
  metrics: z.array(typedMetric).max(20),
  externalParity: z.array(parityCriterionSchema).min(1).max(8).optional(),
  predecessor: criteriaRefSchema.optional(),
  amendmentReason: z.string().min(1).max(256).optional(),
});

function finalizedContract(plan, scenario, trustedRunners) {
  const { attemptsPerArm, minSuccessfulRunsPerVariant, maxExcludedPerArm } = plan.samplePlan;
  if (minSuccessfulRunsPerVariant > attemptsPerArm || maxExcludedPerArm > attemptsPerArm - minSuccessfulRunsPerVariant ||
      Boolean(plan.predecessor) !== Boolean(plan.amendmentReason?.trim())) throw new DebuggerError('INVALID_ARGUMENT');
  const definitions = new Map();
  for (const term of plan.metrics) {
    const definition = metricDefinition(term.metricId);
    if (!definition || definition.version !== term.definitionVersion) throw new DebuggerError('METRIC_DEFINITION_UNSUPPORTED');
    const relative = ['decreaseByAtLeast', 'increaseByAtMost'].includes(term.operator);
    if (term.unit !== (relative ? 'ratio' : definition.unit)) throw new DebuggerError('METRIC_UNIT_MISMATCH');
    const issue = metricPlanIssue(definition, plan);
    if (issue) throw new DebuggerError(issue);
    definitions.set(term.metricId, semanticHash(definition));
  }
  const externalParity = plan.externalParity ?? [];
  const ids = ['functional', 'interventionRevisionsMatch',
    ...(plan.metrics.length ? plan.metrics.map(item => item.criterionId) : ['minSuccessfulRunsPerVariant']),
    ...externalParity.map(item => item.criterionId)];
  const parityRunners = [...new Set(externalParity.map(item => item.authority))]
    .map(authority => trustedRunners.find(item => item.authority === authority));
  if (externalParity.length && (!plan.armBuildIds || parityRunners.some(item => !item))) {
    throw new DebuggerError('PRECONDITION_FAILED');
  }
  if (!plan.scenario.assertions.length || new Set(ids).size !== ids.length ||
      (!plan.metrics.length && !externalParity.length && !plan.scenario.assertions.some(item => item.kind === 'appMeasurement')) ||
      plan.metrics.some(item => ['decreaseByAtLeast', 'increaseByAtMost'].includes(item.operator) &&
        (item.value < 0 || (item.operator === 'decreaseByAtLeast' && item.value > 1)))) {
    throw new DebuggerError('INVALID_ARGUMENT');
  }
  const fingerprint = tracePolicyFingerprint(plan.captureProfile);
  return {
    scenarioId: scenario.scenarioId, scenarioHash: scenario.scenarioHash,
    arms: plan.arms, captureProfile: plan.captureProfile, samplePlan: plan.samplePlan,
    ...(fingerprint && { tracePolicyFingerprint: fingerprint }),
    allFunctionalAssertionsPass: true, assertionIds: plan.scenario.assertions.map(assertion => assertion.id),
    metrics: plan.metrics, metricDefinitionHashes: Object.fromEntries(definitions),
    ...(plan.scenario.schemaVersion === 2 && {
      phasePlan: { definitionVersion: phaseVersion, repeat: plan.scenario.repeat, phases: plan.scenario.phases },
    }),
    ...(plan.armBuildIds && { armBuildIds: plan.armBuildIds }),
    ...(externalParity.length && { externalParity, parityRunners }),
  };
}

export async function registerCriteria(store, raw, { actor = 'diagnostic-server', trustedRunners = [] } = {}) {
  const parsed = registrationSchema.safeParse(raw);
  if (!parsed.success) throw new DebuggerError('INVALID_ARGUMENT');
  const plan = parsed.data;
  const scenarioHash = semanticHash(plan.scenario);
  const contract = finalizedContract(plan, { scenarioId: 'scenario-' + scenarioHash, scenarioHash }, trustedRunners);
  const criteriaHash = semanticHash(contract);
  if (plan.predecessor) {
    const predecessor = await store.getCriteria(plan.predecessor);
    if (predecessor.criteriaHash === criteriaHash) throw new DebuggerError('CRITERIA_IMMUTABLE');
  }
  await store.saveScenario(plan.scenario);
  const registered = {
    schemaVersion: 1, experimentId: 'experiment-' + randomUUID(), registeredAt: new Date().toISOString(),
    actor: actor === 'mcp-client' ? 'mcp-client' : 'diagnostic-server', criteriaHash, contract,
    ...(plan.predecessor ? { predecessor: plan.predecessor, amendmentReason: plan.amendmentReason.trim() } : {}),
  };
  return { ...await store.saveCriteria(registered), criteriaHash, experimentId: registered.experimentId, scenarioId: contract.scenarioId };
}

export function assertAttemptContract(registered, attempt, arm, fingerprint = tracePolicyFingerprint(attempt.captureMode)) {
  const { contract } = registered;
  if (!['baseline', 'current'].includes(arm) || attempt.scenarioId !== contract.scenarioId ||
      attempt.scenarioHash !== contract.scenarioHash || attempt.captureMode !== contract.captureProfile ||
      attempt.revision !== contract.arms[arm] ||
      (contract.tracePolicyFingerprint && fingerprint !== contract.tracePolicyFingerprint)) throw new DebuggerError('PRECONDITION_FAILED');
  const pin = attempt.buildPin ?? attempt.buildBinding?.pin;
  if (contract.armBuildIds && pin?.buildId !== contract.armBuildIds[arm]) throw new DebuggerError('BUILD_IDENTITY_MISMATCH');
}

export function assertRegisteredAttempt(registered, binding, manifest, arm, index) {
  assertAttemptContract(registered, manifest, arm, manifest.environment?.tracePolicyFingerprint ?? null);
  const membership = manifest.experiment;
  const createdAt = Date.parse(manifest.createdAt);
  if (membership?.criteriaRef !== binding.criteriaRef || membership.criteriaHash !== binding.criteriaHash ||
      membership.experimentId !== binding.experimentId || membership.arm !== arm || membership.attemptIndex !== index ||
      !Number.isFinite(createdAt) || createdAt < Date.parse(registered.registeredAt)) {
    throw new DebuggerError('PRECONDITION_FAILED');
  }
}

export function validateRegisteredSeries(registered, criteriaRef, attempts, baseline, current) {
  for (const [arm, series] of [['baseline', baseline], ['current', current]]) {
    const members = attempts[arm];
    // Membership is a durable reservation. Reordering or omitting any attempt requires a new experiment.
    if (members.length !== registered.contract.samplePlan.attemptsPerArm ||
        series.length !== members.length || series.some((id, index) => id !== members[index])) {
      throw new DebuggerError('PRECONDITION_FAILED');
    }
  }
  return { criteriaRef, criteriaHash: registered.criteriaHash, experimentId: registered.experimentId };
}

export function criteriaComparisonOptions(registration) {
  const { samplePlan, metrics } = registration.contract;
  return {
    schemaVersion: 2, metricIds: [...new Set(metrics.map(item => item.metricId))],
    matching: { pairing: samplePlan.pairing, maxExcludedPerArm: samplePlan.maxExcludedPerArm },
  };
}

export function decideRegistered(comparison, registered, criteriaRef, { requireBuild = false, attestations = [] } = {}) {
  if (comparison.schemaVersion !== 2 || comparison.criteriaRef !== criteriaRef ||
      comparison.criteriaHash !== registered.criteriaHash || comparison.experimentId !== registered.experimentId ||
      comparison.scenarioHash !== registered.contract.scenarioHash) throw new DebuggerError('CRITERIA_IMMUTABLE');

  const { metrics, samplePlan } = registered.contract;
  const options = criteriaComparisonOptions(registered);
  if (!comparison.matching || semanticHash(comparison.matching) !== semanticHash(options.matching) ||
      comparison.baselineRunIds.length !== samplePlan.attemptsPerArm ||
      comparison.currentRunIds.length !== samplePlan.attemptsPerArm) throw new DebuggerError('CRITERIA_IMMUTABLE');
  const usableMetrics = { ...comparison.metrics };
  for (const term of metrics) {
    if (!Object.hasOwn(usableMetrics, term.metricId)) continue;
    const metric = usableMetrics[term.metricId];
    const attempts = [...metric.baseline.attempts, ...metric.current.attempts];
    const eligible = attempts.filter(item => item.eligibility === 'eligible');
    const pinned = registered.contract.metricDefinitionHashes?.[term.metricId];
    const definition = metricDefinition(term.metricId);
    const differingDefinition = (pinned && (!definition || semanticHash(definition) !== pinned)) ||
      eligible.some(item => item.definitionVersion !== term.definitionVersion ||
        (pinned && item.definitionHash !== pinned));
    const missingRefs = eligible.some(item => !item.sourceRefs?.length || !item.sourceCoverageRefs?.length || !item.windowId);
    if (differingDefinition || missingRefs) {
      usableMetrics[term.metricId] = {
        ...metric, status: 'unavailable',
        reason: differingDefinition ? 'Metric definition differs from registered criteria' : 'Metric provenance is missing',
      };
    }
  }
  const legacyTerms = metrics.map(({ criterionId: _id, definitionVersion: _version, ...item }) => item);
  const { results: [functional, ...metricChecks] } = verify({ ...comparison, metrics: usableMetrics }, {
    minSuccessfulRunsPerVariant: samplePlan.minSuccessfulRunsPerVariant, metrics: legacyTerms,
  });
  const checks = [{ criterionId: 'functional', status: functional.status, evidenceRefs: comparison.baselineRunIds.concat(comparison.currentRunIds) }];
  if (!metrics.length) {
    checks.push({ ...metricChecks[0], criterionId: 'minSuccessfulRunsPerVariant',
      evidenceRefs: comparison.baselineRunIds.concat(comparison.currentRunIds) });
  }
  for (const [index, term] of metrics.entries()) {
    const metric = usableMetrics[term.metricId];
    const paired = samplePlan.pairing === 'ordered-pairs';
    const pinned = Boolean(registered.contract.metricDefinitionHashes);
    const arms = [metric?.baseline.attempts ?? [], metric?.current.attempts ?? []];
    const sourceCoverageRefs = arms.flatMap(arm => arm.flatMap(item => item.sourceCoverageRefs ?? []).slice(0, 2));
    const evidenceRefs = metric?.status === 'measured'
      ? arms.flatMap((arm, side) => {
        const eligible = arm.filter((item, index) =>
          item.eligibility === 'eligible' && (!paired || arms[1 - side][index]?.eligibility === 'eligible'));
        const refs = eligible.flatMap(item => pinned && !item.evidenceRefs?.length ? item.sourceRefs ?? [] : item.evidenceRefs ?? []);
        return pinned ? refs.slice(0, 2) : refs;
      }).slice(0, 8)
      : [];
    checks.push({ ...metricChecks[index], criterionId: term.criterionId, evidenceRefs, ...(pinned && { sourceCoverageRefs }) });
  }
  if (requireBuild || registered.contract.armBuildIds) {
    const { arms, armBuildIds } = registered.contract;
    const matches = armBuildIds && ['baseline', 'current'].every(arm =>
      comparison.measuredBuilds?.[arm]?.buildId === armBuildIds[arm] && comparison.measuredBuilds[arm].revision === arms[arm]);
    checks.push({ criterionId: 'interventionRevisionsMatch', status: matches ? 'pass' : 'inconclusive',
      evidenceRefs: comparison.baselineRunIds.concat(comparison.currentRunIds) });
  }
  const verdict = items => items.some(item => item.status === 'fail') ? 'fail'
    : comparison.comparability.status !== 'comparable' || items.some(item => item.status !== 'pass') ? 'inconclusive' : 'pass';
  const nativeVerificationStatus = verdict(checks);
  const externalParity = evaluateExternalParity(registered.contract, attestations);
  const acceptanceStatus = verdict([...checks, ...externalParity]);
  return {
    schemaVersion: 2, comparisonId: 'comparison-' + semanticHash(comparison),
    criteriaId: criteriaRef, criteriaHash: registered.criteriaHash, experimentId: registered.experimentId,
    ...(registered.contract.metricDefinitionHashes && { hypothesisStatus: 'not-assessed' }),
    acceptanceStatus, nativeVerificationStatus, status: acceptanceStatus,
    ...(externalParity.length && { externalParity }),
    runIds: comparison.baselineRunIds.concat(comparison.currentRunIds), checks,
    limitations: comparison.comparability.reasons,
  };
}

export function verificationMarkdown(decision) {
  const lines = [
    '# Registered experiment verification', '',
    'Acceptance **' + decision.acceptanceStatus + '**', '',
    '- Native verification **' + decision.nativeVerificationStatus + '**',
    '- Experiment ' + decision.experimentId,
    '- Criteria ' + decision.criteriaId + ' (SHA-256 ' + decision.criteriaHash + ')',
    '- Comparison ' + decision.comparisonId,
    ...(decision.hypothesisStatus ? ['- Verification verification-' + semanticHash(decision)] : []), '',
  ];
  for (const check of decision.checks) {
    lines.push('- ' + check.criterionId + ' **' + check.status + '**' +
      (check.observed === undefined ? '' : ' (observed ' + check.observed + ' ' + check.unit + ')'));
  }
  for (const check of decision.externalParity ?? []) {
    lines.push('- External parity ' + check.criterionId + ' **' + check.status + '** (' + check.authority + ', ' + check.arm + ')');
  }
  return lines.join('\n') + '\n';
}
