import { seriesBuild } from '../evidence/build-identity.mjs';
import { canonicalJson, codepointCompare, evidenceError, semanticHash } from '../evidence/index.mjs';

import { assessMetric, eligibilityMetricIds, environmentStratum } from './eligibility.mjs';

const requiredEnvironment = [
  'browserVersion', 'backendVersion', 'backendSchemaHash', 'os', 'arch', 'hardware', 'headless', 'viewport', 'reset', 'captureMode',
];
const seriesCap = 20;
const allowedUnits = new Set(['ms', 'bytes', 'count', 'ratio', 'fps', 'hz']);
const operators = new Set(['lte', 'gte', 'decreaseByAtLeast', 'increaseByAtMost']);
const metricPattern = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/;
const failureStates = new Set(['failed', 'cancelled', 'interrupted']);
const runStates = new Set(['completed', 'partial', ...failureStates]);

function quantile(sorted, percentile) {
  const index = percentile * (sorted.length - 1);
  const lower = Math.floor(index);
  const upper = Math.ceil(index);
  return sorted[lower] + (sorted[upper] - sorted[lower]) * (index - lower);
}

function describe(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const n = sorted.length;
  return {
    n, values, min: sorted[0], max: sorted[n - 1],
    ...(n ? { median: quantile(sorted, 0.5) } : {}),
    ...(n >= 5 ? { iqr: quantile(sorted, 0.75) - quantile(sorted, 0.25), quartileEstimator: 'linear-(n-1)p' } : {}),
  };
}

function checks(attempt) {
  const { status, assertions = [], steps = [] } = attempt.manifest;
  if ([...assertions, ...steps].some(item => item.status === 'fail' || item.passed === false)) return 'fail';
  const expected = attempt.assertionIds;
  if (!assertions.length || failureStates.has(status) ||
      (expected && (expected.length !== assertions.length || expected.some((id, index) => id !== assertions[index].id))) ||
      [...assertions, ...steps].some(item => item.status !== 'pass' && item.passed !== true)) return 'inconclusive';
  return 'pass';
}

function toEntry(entry) {
  const manifest = entry?.manifest;
  if (!manifest || typeof manifest.runId !== 'string' || !runStates.has(manifest.status)) {
    throw evidenceError('INVALID_ARGUMENT', 'Comparison requires finalized runs');
  }
  if (entry.report && entry.report.runId !== manifest.runId) throw evidenceError('UNSAFE_ARTIFACT', 'Report belongs to another run');
  return { manifest, report: entry.report, evidence: entry.evidence, assessed: entry.assessed, phasePlan: entry.phasePlan, functional: checks(entry) };
}

function uniqueSeries(input) {
  if (!Array.isArray(input) || !input.length || input.length > seriesCap) {
    throw evidenceError('INVALID_ARGUMENT', 'Comparison requires one to twenty attempts per variant');
  }
  return input.map(toEntry);
}

function comparability(entries, schemaVersion) {
  const reasons = new Set();
  const first = entries[0].manifest;
  if (!first.scenarioHash || entries.some(({ manifest }) => manifest.scenarioHash !== first.scenarioHash)) {
    reasons.add('Scenario hashes are missing or differ');
  }
  for (const key of requiredEnvironment) {
    if (entries.some(({ manifest }) => manifest.environment?.[key] === undefined || manifest.environment?.[key] === null)) {
      reasons.add(`Environment is missing ${key}`);
    }
  }
  const environments = entries.map(({ manifest }) => schemaVersion === 2 ? environmentStratum(manifest.environment) : manifest.environment ?? {});
  const dimensions = new Set(environments.flatMap(environment => Object.keys(environment)));
  for (const key of [...dimensions].sort(codepointCompare)) {
    if (environments.some(environment => canonicalJson(environment[key]) !== canonicalJson(environments[0][key]))) {
      reasons.add(`Environment differs in ${metricPattern.test(key) ? key : 'an unknown setting'}`);
    }
  }
  const assertionSignature = ({ assertions = [] }) => canonicalJson(assertions.map(assertion => [assertion.id, assertion.kind]));
  if (entries.some(({ manifest }) => assertionSignature(manifest) !== assertionSignature(first))) {
    reasons.add('Functional assertion shape differs between attempts');
  }
  if (schemaVersion === 1 && entries.some(entry => entry.functional !== 'pass')) {
    reasons.add('Some attempts lack passing functional assertions');
  }
  return { status: reasons.size ? 'inconclusive' : 'comparable', reasons: [...reasons] };
}

function counts(entries) {
  const result = {
    attempted: entries.length, successful: 0, failed: 0, cancelled: 0, interrupted: 0, partial: 0,
    functionalPass: 0, functionalFail: 0, functionalInconclusive: 0, eligibleCompleted: 0,
  };
  for (const { manifest, functional } of entries) {
    result[manifest.status === 'completed' ? 'successful' : manifest.status]++;
    result[functional === 'pass' ? 'functionalPass' : functional === 'fail' ? 'functionalFail' : 'functionalInconclusive']++;
    if (manifest.status === 'completed' && functional === 'pass') result.eligibleCompleted++;
  }
  return result;
}

function seriesMetric(entries, metricId) {
  return entries.map(({ manifest, report, functional }) => {
    const metric = report?.metrics?.[metricId];
    if (manifest.status !== 'completed' || functional !== 'pass' || metric?.status !== 'measured' ||
        !Number.isFinite(metric.value) || !allowedUnits.has(metric.unit) || !metric.method) {
      return { runId: manifest.runId, status: 'unavailable' };
    }
    return { runId: manifest.runId, ...metric };
  });
}

export function assessRunMetrics(entry, metricIds = eligibilityMetricIds) {
  const checked = toEntry(entry);
  return Object.fromEntries(metricIds.slice(0, 32).map(id => [id, assessMetric(checked, id)]));
}

function v2Series(entries, metricId) {
  return entries.map(entry => (Object.hasOwn(entry.assessed ?? {}, metricId) ? entry.assessed[metricId] : assessMetric(entry, metricId)));
}

function summarizeMetric(baseline, current, metricId, comparable, schemaVersion, matching) {
  const scoped = schemaVersion === 2;
  const baselineAttempts = scoped ? v2Series(baseline, metricId) : seriesMetric(baseline, metricId);
  const currentAttempts = scoped ? v2Series(current, metricId) : seriesMetric(current, metricId);
  const eligible = sample => scoped ? sample.eligibility === 'eligible' : sample.status === 'measured';
  const keep = (attempts, other) => attempts.filter((sample, index) =>
    eligible(sample) && (matching.pairing !== 'ordered-pairs' || (other[index] && eligible(other[index]))));
  const outcomes = (attempts, other) => attempts.map((sample, index) => {
    if (!eligible(sample)) return { ...sample, included: false };
    if (matching.pairing === 'ordered-pairs' && !eligible(other[index])) {
      return { ...sample, included: false, exclusionReason: 'PAIRED_ATTEMPT_INELIGIBLE' };
    }
    return { ...sample, included: true };
  });
  const baseObserved = keep(baselineAttempts, currentAttempts);
  const currentObserved = keep(currentAttempts, baselineAttempts);
  const methods = new Set([...baseObserved, ...currentObserved].map(item =>
    canonicalJson([item.unit, item.method, item.definitionVersion, item.captureFingerprint])));
  const excludedBaseline = baselineAttempts.length - baseObserved.length;
  const excludedCurrent = currentAttempts.length - currentObserved.length;
  const exceededExclusionBudget = scoped && Math.max(excludedBaseline, excludedCurrent) > matching.maxExcludedPerArm;
  const left = describe(baseObserved.map(item => item.value));
  const right = describe(currentObserved.map(item => item.value));
  const result = {
    direction: (/throughput|fps/.test(metricId) || metricId === 'frame.raf.rate') ? 'higher-is-better' : 'lower-is-better',
    baseline: { ...left, attempts: scoped ? outcomes(baselineAttempts, currentAttempts) : baselineAttempts },
    current: { ...right, attempts: scoped ? outcomes(currentAttempts, baselineAttempts) : currentAttempts },
    ...(scoped ? { excluded: { baseline: excludedBaseline, current: excludedCurrent } } : {}),
  };
  if (!comparable || methods.size !== 1 || !left.n || !right.n || exceededExclusionBudget) {
    const reason = !comparable ? 'Runs are not comparable' : methods.size > 1
      ? scoped ? 'Measurement methods, units or capture fingerprints differ' : 'Measurement methods or units differ'
      : !left.n || !right.n ? 'A variant lacks eligible measured samples' : 'The declared exclusion budget was exceeded';
    return { ...result, status: 'unavailable', reason };
  }
  const paired = matching.pairing === 'ordered-pairs';
  const differences = paired ? currentObserved.map((sample, index) => sample.value - baseObserved[index].value) : [];
  const pairedDeltas = paired ? describe(differences) : undefined;
  const absoluteDelta = paired ? pairedDeltas.median : right.median - left.median;
  const relative = paired
    ? baseObserved.some(sample => sample.value === 0)
      ? undefined
      : describe(differences.map((delta, index) => delta / baseObserved[index].value)).median
    : left.median !== 0 ? absoluteDelta / left.median : undefined;
  return {
    ...result,
    status: 'measured', unit: baseObserved[0].unit, method: baseObserved[0].method, absoluteDelta,
    ...(pairedDeltas ? { pairedDeltas } : {}),
    relativeDelta: Number.isFinite(relative)
      ? { status: 'measured', value: relative, unit: 'ratio' }
      : { status: 'unavailable', unit: 'ratio', reason: (paired ? baseObserved.some(sample => sample.value === 0) : left.median === 0)
        ? 'Baseline is zero' : 'Relative delta exceeds finite range' },
  };
}

export function compare(baselineRuns, currentRuns, { metricIds, schemaVersion = 1, matching: configuredMatching } = {}) {
  const matching = { pairing: 'unpaired', maxExcludedPerArm: 0, ...configuredMatching };
  if (![1, 2].includes(schemaVersion) || (schemaVersion === 1 && configuredMatching !== undefined) ||
      !['unpaired', 'ordered-pairs'].includes(matching.pairing) ||
      !Number.isSafeInteger(matching.maxExcludedPerArm) || matching.maxExcludedPerArm < 0 || matching.maxExcludedPerArm > seriesCap ||
      Object.keys(matching).some(key => !['pairing', 'maxExcludedPerArm'].includes(key))) {
    throw evidenceError('INVALID_ARGUMENT', 'Invalid comparison schema or matching policy');
  }
  const baseline = uniqueSeries(baselineRuns);
  const current = uniqueSeries(currentRuns);
  const entries = [...baseline, ...current];
  if (new Set(entries.map(({ manifest }) => manifest.runId)).size !== entries.length) {
    throw evidenceError('INVALID_ARGUMENT', 'Each attempt may appear only once in a comparison');
  }
  if (matching.pairing === 'ordered-pairs' && baseline.length !== current.length) {
    throw evidenceError('INVALID_ARGUMENT', 'Ordered pairs require equally sized arms');
  }
  const compatibility = comparability(entries, schemaVersion);
  const defaults = schemaVersion === 2 ? eligibilityMetricIds :
    [...new Set(entries.flatMap(({ report }) => Object.keys(report?.metrics ?? {})))].sort(codepointCompare);
  const selected = metricIds === undefined ? defaults.slice(0, 32) : metricIds;
  if (!Array.isArray(selected) || selected.length > 32 || new Set(selected).size !== selected.length ||
      selected.some(id => typeof id !== 'string' || !metricPattern.test(id) || ['constructor', 'prototype', '__proto__'].includes(id))) {
    throw evidenceError('INVALID_ARGUMENT', 'Provide up to 32 distinct metric identifiers');
  }
  return {
    schemaVersion, ...(schemaVersion === 2 ? { matching } : {}),
    scenarioHash: baseline[0].manifest.scenarioHash,
    baselineRunIds: baseline.map(({ manifest }) => manifest.runId),
    currentRunIds: current.map(({ manifest }) => manifest.runId),
    baselineRevisions: [...new Set(baseline.map(({ manifest }) => manifest.revision).filter(Boolean))].sort(codepointCompare),
    currentRevisions: [...new Set(current.map(({ manifest }) => manifest.revision).filter(Boolean))].sort(codepointCompare),
    ...(entries.some(({ manifest }) => manifest.buildBinding) && {
      measuredBuilds: { baseline: seriesBuild(baseline), current: seriesBuild(current) },
    }),
    comparability: compatibility,
    counts: { baseline: counts(baseline), current: counts(current) },
    metrics: Object.fromEntries([...selected].sort(codepointCompare).map(id => [
      id, summarizeMetric(baseline, current, id, compatibility.status === 'comparable', schemaVersion, matching),
    ])),
  };
}

function evaluateMetric(comparison, criterion, minSamples) {
  const { metricId, operator, value, unit } = criterion;
  const metric = comparison.metrics[metricId];
  if (!metric || metric.status !== 'measured') return { status: 'inconclusive', reason: metric?.reason ?? 'Metric is unavailable' };
  if (Math.min(metric.baseline.n, metric.current.n) < minSamples) {
    return { status: 'inconclusive', reason: 'Too few eligible samples for the criterion' };
  }
  if (operator === 'lte' || operator === 'gte') {
    if (unit !== metric.unit) return { status: 'inconclusive', reason: 'Units do not match the measured metric' };
    const observed = metric.current.median;
    return { status: (operator === 'lte' ? observed <= value : observed >= value) ? 'pass' : 'fail', observed, unit };
  }
  if (metric.relativeDelta.status !== 'measured') {
    return { status: 'inconclusive', reason: metric.relativeDelta.reason };
  }
  const observed = metric.relativeDelta.value;
  // A measured improvement within observed interquartile spread is not conclusive.
  const spread = Math.max(metric.baseline.iqr ?? 0, metric.current.iqr ?? 0);
  if (operator === 'decreaseByAtLeast' && observed <= -value && spread > 0 && Math.abs(metric.absoluteDelta) <= spread) {
    return { status: 'inconclusive', reason: 'Observed change is comparable to within-variant variation', observed, unit };
  }
  return { status: observed <= (operator === 'decreaseByAtLeast' ? -value : value) ? 'pass' : 'fail', observed, unit };
}

function safeIntervention(value, comparison) {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).some(key => !['description', 'baselineRevision', 'currentRevision'].includes(key)) ||
      typeof value.description !== 'string' || !value.description.trim() || value.description.length > 512 ||
      [value.baselineRevision, value.currentRevision].some(revision => typeof revision !== 'string' || !revision || revision.length > 128)) {
    throw evidenceError('INVALID_ARGUMENT', 'Invalid recorded intervention');
  }
  return {
    ...value,
    revisionsMatch: comparison.measuredBuilds?.baseline?.revision === value.baselineRevision &&
      comparison.measuredBuilds?.current?.revision === value.currentRevision,
  };
}

export function verify(comparison, criteria, intervention) {
  if (!comparison?.comparability || !comparison.counts || !comparison.metrics || !criteria || typeof criteria !== 'object' ||
      Object.keys(criteria).some(key => !['allFunctionalAssertionsPass', 'minSuccessfulRunsPerVariant', 'metrics'].includes(key)) ||
      criteria.allFunctionalAssertionsPass !== undefined && typeof criteria.allFunctionalAssertionsPass !== 'boolean') {
    throw evidenceError('INVALID_ARGUMENT', 'Invalid criteria');
  }
  const minSamples = criteria.minSuccessfulRunsPerVariant ?? 5;
  const metricCriteria = criteria.metrics ?? [];
  if (!Number.isSafeInteger(minSamples) || minSamples < 1 || minSamples > seriesCap ||
      !Array.isArray(metricCriteria) || metricCriteria.length > 32 ||
      metricCriteria.some(item => !item || Object.keys(item).some(key => !['metricId', 'operator', 'value', 'unit'].includes(key)) ||
        typeof item.metricId !== 'string' || !metricPattern.test(item.metricId) || !operators.has(item.operator) || !Number.isFinite(item.value) ||
        !allowedUnits.has(item.unit) || ['decreaseByAtLeast', 'increaseByAtMost'].includes(item.operator) &&
          (item.unit !== 'ratio' || item.value < 0 || item.operator === 'decreaseByAtLeast' && item.value > 1))) {
    throw evidenceError('INVALID_ARGUMENT', 'Invalid metric criterion');
  }
  const interventionRecord = safeIntervention(intervention, comparison);
  const results = [];
  if (criteria.allFunctionalAssertionsPass ?? true) {
    const { baseline, current } = comparison.counts;
    const failed = baseline.functionalFail + current.functionalFail;
    const unknown = baseline.functionalInconclusive + current.functionalInconclusive;
    results.push({ criterion: 'allFunctionalAssertionsPass', status: failed ? 'fail' : unknown ? 'inconclusive' : 'pass',
      failedAttempts: failed, inconclusiveAttempts: unknown });
  }
  if (comparison.schemaVersion !== 2 || !metricCriteria.length) {
    const minObserved = Math.min(comparison.counts.baseline.eligibleCompleted, comparison.counts.current.eligibleCompleted);
    results.push({ criterion: 'minSuccessfulRunsPerVariant', status: minObserved >= minSamples ? 'pass' : 'inconclusive', inferredFromAttempts: minObserved });
  }
  for (const metric of metricCriteria) {
    results.push({ criterion: 'metric', ...metric, ...evaluateMetric(comparison, metric, minSamples) });
  }
  if (interventionRecord) {
    results.push({ criterion: 'interventionRevisionsMatch', status: interventionRecord.revisionsMatch ? 'pass' : 'inconclusive' });
  }
  const comparable = comparison.comparability.status === 'comparable';
  const status = results.some(result => result.status === 'fail') ? 'fail' :
    !comparable || results.some(result => result.status === 'inconclusive') ? 'inconclusive' : 'pass';
  return {
    schemaVersion: 1, status,
    comparisonId: `comparison-${semanticHash(comparison)}`,
    runIds: [...comparison.baselineRunIds, ...comparison.currentRunIds],
    criteria: { allFunctionalAssertionsPass: criteria.allFunctionalAssertionsPass ?? true, minSuccessfulRunsPerVariant: minSamples, metrics: metricCriteria },
    results, comparability: comparison.comparability, ...(interventionRecord ? { intervention: interventionRecord } : {}),
  };
}
