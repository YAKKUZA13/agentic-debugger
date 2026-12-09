import { codepointCompare } from '../evidence/index.mjs';

export const compactVersion = 'diagnostic-compact-v1';
const maxFindings = 8;
const maxSources = 24;
const maxMetrics = 32;
const maxRefCount = 2;
const commonSources = new Set([
  'event-timing', 'long-task', 'network', 'runtime', 'chrome-trace', 'browser-loaf',
  'perfetto', 'perfetto-cpu', 'perfetto-layout', 'cdp-cpu', 'perfetto-gc', 'webmcp-snapshot',
]);

function projection(items, limit) {
  return items.length > limit ? { shown: items.slice(0, limit), omitted: items.length - limit } : { shown: items, omitted: 0 };
}

function statusCounts(items) {
  const values = {};
  for (const item of items) values[item.status] = (values[item.status] ?? 0) + 1;
  return values;
}

function sourceCoverage(rows) {
  const grouped = Map.groupBy(rows, item => item.sourceId);
  return [...grouped.entries()].sort((a, b) => Number(commonSources.has(b[0])) - Number(commonSources.has(a[0])) ||
    codepointCompare(a[0], b[0])).map(([sourceId, items]) => ({
    sourceId, scopes: items.length, statuses: statusCounts(items),
    samples: items.reduce((count, item) => count + (item.observedCount ?? 0), 0),
    ...(items.some(item => item.droppedCount !== undefined) ? { dropped: items.reduce((count, item) => count + (item.droppedCount ?? 0), 0) } : {}),
  }));
}

function reportSummary(report, minimal) {
  const coverage = projection(sourceCoverage(report.coverage ?? []), minimal ? 8 : maxSources);
  const findings = projection(report.findings ?? [], minimal ? 2 : maxFindings);
  const metrics = projection(Object.entries(report.metrics ?? {}).sort(([a], [b]) => codepointCompare(a, b)), minimal ? 8 : maxMetrics);
  return {
    schemaVersion: report.schemaVersion, runId: report.runId, status: report.status, semanticHash: report.semanticHash,
    artifactIds: (report.artifactIds ?? []).slice(0, 8),
    findings: findings.shown.map(item => findingSummary(item)),
    omittedFindings: findings.omitted,
    coverage: coverage.shown, coverageTotals: statusCounts(report.coverage ?? []), omittedCoverageSources: coverage.omitted,
    metrics: Object.fromEntries(metrics.shown.map(([id, item]) => [id, {
      status: item.status, unit: item.unit, value: item.value, sampleCount: item.sampleCount, reason: item.reason?.slice(0, 120),
    }])),
    omittedMetrics: metrics.omitted,
    limitations: (report.limitations ?? []).slice(0, 4).map(text => text.slice(0, 120)), limitationCount: report.limitations?.length ?? 0,
    detailSections: ['findings', 'coverage', 'metrics'],
  };
}

function findingSummary({ id, ruleId, category, assessment, severity, summary, evidence, missingEvidence }) {
  return {
    id, ruleId, category, assessment, severity, summary: summary?.slice(0, 200),
    evidence: (evidence ?? []).slice(0, maxRefCount), evidenceCount: evidence?.length ?? 0,
    missingEvidence: (missingEvidence ?? []).slice(0, 2).map(text => text.slice(0, 120)), missingEvidenceCount: missingEvidence?.length ?? 0,
  };
}

function comparisonMetric(item) {
  return {
    status: item.status, reason: item.reason?.slice(0, 120), method: item.method?.slice(0, 96), unit: item.unit,
    absoluteDelta: item.absoluteDelta, relativeDelta: item.relativeDelta, excluded: item.excluded,
    baseline: { n: item.baseline?.n, median: item.baseline?.median },
    current: { n: item.current?.n, median: item.current?.median },
  };
}

function observationSummary(observation) {
  const { id, kind, sourceId, context, startMs, endMs, sourceRefs = [], metrics = {} } = observation;
  const grouped = projection(Object.entries(metrics).sort(([a], [b]) => codepointCompare(a, b)), 12);
  return { id, kind, sourceId, context, startMs, endMs, sourceRefs: sourceRefs.slice(0, 4), sourceRefCount: sourceRefs.length,
    metrics: Object.fromEntries(grouped.shown.map(([name, value]) => [name, {
      status: value.status, unit: value.unit, value: value.value, sampleCount: value.sampleCount,
      method: value.method?.slice(0, 96), reason: value.reason?.slice(0, 120),
    }])),
    omittedMetrics: grouped.omitted, detailSections: ['metrics'],
  };
}

function comparisonSummary(comparison, minimal) {
  const metrics = Object.entries(comparison.metrics ?? {}).sort(([a], [b]) => codepointCompare(a, b));
  const maximum = minimal ? 12 : maxMetrics;
  return {
    schemaVersion: comparison.schemaVersion, criteriaRef: comparison.criteriaRef, criteriaHash: comparison.criteriaHash,
    experimentId: comparison.experimentId, comparisonId: comparison.comparisonId,
    scenarioHash: comparison.scenarioHash,
    baselineRunIds: comparison.baselineRunIds, currentRunIds: comparison.currentRunIds,
    counts: comparison.counts, comparability: comparison.comparability ? {
      status: comparison.comparability.status, reasons: comparison.comparability.reasons?.slice(0, 4).map(text => text.slice(0, 120)),
    } : undefined, matching: comparison.matching,
    metrics: Object.fromEntries(metrics.slice(0, maximum).map(([id, item]) => [id, comparisonMetric(item)])),
    omittedMetrics: Math.max(0, metrics.length - maximum),
    detailSections: ['metrics', 'metricId+arm'],
  };
}

function verificationSummary(verification) {
  const { schemaVersion, status, acceptanceStatus, nativeVerificationStatus, hypothesisStatus, criteriaId, criteriaHash,
    experimentId, verificationId, comparisonId, runIds, comparability, limitations } = verification;
  const checks = verification.checks ?? verification.results ?? [];
  const key = verification.checks ? 'checks' : 'results';
  return {
    schemaVersion, status, acceptanceStatus, nativeVerificationStatus, hypothesisStatus, criteriaId, criteriaHash,
    experimentId, verificationId, comparisonId, runIds, comparability,
    [key]: checks.map(({ criterionId, criterion, metricId, status: outcome, observed, unit, reason, evidenceRefs, sourceCoverageRefs }) => ({
      criterionId, criterion, metricId, status: outcome, observed, unit, reason: reason?.slice(0, 120),
      evidenceRefs: evidenceRefs?.slice(0, 1), evidenceRefCount: evidenceRefs?.length,
      sourceCoverageRefs: sourceCoverageRefs?.slice(0, 1),
    })),
    limitations: limitations?.slice(0, 4).map(text => text.slice(0, 120)), limitationCount: limitations?.length,
    ...(verification.externalParity && { externalParity: verification.externalParity.map(check => ({
      ...check, evidenceRefs: check.evidenceRefs.slice(0, 1), evidenceRefCount: check.evidenceRefs.length,
    })) }),
    detailSections: ['checks'],
  };
}

export function compactInspection(value, input, { minimal = false } = {}) {
  const { type } = value;
  const body = type === 'report' ? reportSummary(value.report, minimal)
    : type === 'comparison' && !input.metricId ? comparisonSummary(value.comparison, minimal)
    : type === 'verification' ? verificationSummary(value.verification)
    : type === 'finding' ? findingSummary(value.finding)
    : type === 'observation' ? observationSummary(value.observation) : undefined;
  if (!body) return undefined;
  return { type, [type]: body, compactVersion, refs: { runId: input.runId, refId: input.refId } };
}

export function inspectSection(value, input) {
  const { type } = value;
  if (['comparison', 'observation'].includes(type)) {
    if (input.section !== 'metrics' || input.metricId) return undefined;
    const data = value[type];
    const rows = Object.entries(data.metrics ?? {}).sort(([a], [b]) => codepointCompare(a, b)).map(
      ([metricId, metric]) => ({ metricId, ...(type === 'comparison' ? comparisonMetric(metric) : metric) }));
    return { type, section: 'metrics', compactVersion, refs: { runId: input.runId, refId: input.refId },
      [type]: type === 'comparison' ? { schemaVersion: data.schemaVersion, comparability: data.comparability?.status }
        : { id: data.id, sourceId: data.sourceId, kind: data.kind, context: data.context }, rows };
  }
  if (type !== 'report' && type !== 'verification') return undefined;
  const data = value[type];
  const field = type === 'verification' && input.section === 'checks' ? data.checks ? 'checks' : 'results' : input.section;
  if ((type === 'report' && !['metrics', 'coverage', 'findings'].includes(field)) ||
      (type === 'verification' && !['checks', 'results'].includes(field))) return undefined;

  const values = data[field] ?? [];
  const rows = field === 'metrics' ? Object.entries(values).sort(([a], [b]) => codepointCompare(a, b))
    .map(([metricId, metric]) => ({ metricId, ...metric })) : values.map(item => {
    if (Buffer.byteLength(JSON.stringify(item), 'utf8') <= 8 * 1024) return item;
    if (field === 'findings') return { ...findingSummary(item), detailTruncated: true };
    if (field === 'coverage') return {
      sourceId: item.sourceId, adapterVersion: item.adapterVersion, status: item.status, scope: item.scope,
      observedCount: item.observedCount, droppedCount: item.droppedCount,
      reasons: item.reasons?.slice(0, 4).map(text => text.slice(0, 120)), detailTruncated: true,
    };
    return verificationSummary({ [field]: [item] })[field][0];
  });
  return {
    type, compactVersion, refs: { runId: input.runId, refId: input.refId }, section: input.section, rows,
    [type]: type === 'report' ? { runId: data.runId, status: data.status, semanticHash: data.semanticHash }
      : { schemaVersion: data.schemaVersion, status: data.status, acceptanceStatus: data.acceptanceStatus,
        nativeVerificationStatus: data.nativeVerificationStatus, criteriaId: data.criteriaId, comparisonId: data.comparisonId },
  };
}
