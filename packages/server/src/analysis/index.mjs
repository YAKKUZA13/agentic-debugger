import { groupInteractions } from './interactions.mjs';
import { frameSource } from '../frame-collector.mjs';
import {
  canonicalJson, codepointCompare, evidenceError, measured, missing, publicObservation, semanticHash,
  validatePersistedReport,
} from '../evidence/index.mjs';
import { networkAdapterVersion } from '../network-collector.mjs';
import { cpuIsStack, cpuSource } from '../cpu-profile.mjs';
import { interactionReportMetrics } from './metric-registry.mjs';
import { pageEvidenceRows } from './query-page.mjs';
import { intervalUnionMs, transformClock } from './timing.mjs';
export { intervalUnionMs } from './timing.mjs';
export { compare, verify } from './comparison.mjs';

const analyzerVersion = '1.0.0';
const defaults = Object.freeze({
  slowInteractionMs: 200, phaseMs: 50, phaseShare: 0.5, longTaskMs: 50,
  taskOverlapMs: 20, taskOverlapShare: 0.5, cpuMinSamples: 10,
  layoutMs: 16, slowNetworkMs: 300, appOperationMs: 200,
});
const source = {
  interactions: ['event-timing'],
  tasks: ['long-task', 'chrome-trace'],
  cpu: ['perfetto-cpu'],
  layout: ['perfetto-layout', 'browser-loaf'],
  network: ['network'],
  runtime: ['runtime'],
  app: ['legacy-snapshot', 'webmcp-snapshot'],
};
const allCpuSources = [...source.cpu, cpuSource];
const categories = new Set(['auto', 'responsiveness', 'cpu', 'rendering', 'network', 'runtime']);
const knownSeverity = ['critical', 'warning', 'info'];
const overlapInteractionLimit = 256;
const evidenceRef = (evidence, observation) => ({ artifactId: evidence.artifactId, observationId: observation.id });

function measuredMetric(item, metricId, unit = 'ms') {
  const metric = item?.metrics[metricId];
  return metric?.status === 'measured' && metric.unit === unit && metric.value >= 0 ? metric : undefined;
}

function cpuScore(item) {
  return measuredMetric(item, 'selfWeight')?.value ?? measuredMetric(item, 'selfSamples', 'count')?.value ?? -1;
}

function topCpu(observations) {
  return observations.toSorted((a, b) => cpuScore(b) - cpuScore(a) || codepointCompare(a.id, b.id))
    .map(item => publicObservation(item, { functionNames: true }));
}

function observationsOf(evidence, kind, sources) {
  return evidence.observations.filter(item => sources.includes(item.sourceId) && item.kind === kind);
}

function coverageOf(evidence, sources) {
  const primary = evidence.coverage.filter(entry => sources.includes(entry.sourceId));
  if (!primary.length) return 'unavailable';
  const sourceStates = sources.map(id => primary.filter(entry => entry.sourceId === id)).filter(entries => entries.length);
  if (sourceStates.some(entries => entries.every(entry => entry.status === 'complete'))) return 'complete';
  if (primary.some(entry => ['complete', 'partial'].includes(entry.status))) return 'partial';
  return primary.every(entry => entry.status === 'not-applicable') ? 'not-applicable' : 'unavailable';
}

function sameDocument(left, right) {
  return Boolean(left.documentId && left.targetId && left.documentId === right.documentId && left.targetId === right.targetId);
}

const documentKey = ({ documentId, targetId }) => canonicalJson([documentId, targetId]);


export function deriveInteraction(startTime, processingStart, processingEnd, duration, precisionMs = 8) {
  if (![startTime, processingStart, processingEnd, duration, precisionMs].every(Number.isFinite) ||
      startTime < 0 || processingStart < startTime || processingEnd < processingStart || duration < 0 || precisionMs < 0) {
    throw evidenceError('INVALID_ARGUMENT', 'Invalid Event Timing boundaries');
  }
  const inputDelay = processingStart - startTime;
  const processing = processingEnd - processingStart;
  const remainder = duration - inputDelay - processing;
  return {
    duration: measured(duration, 'ms', 'event-timing-duration'),
    inputDelay: measured(inputDelay, 'ms', 'event-timing-boundaries'),
    processing: measured(processing, 'ms', 'event-timing-boundaries'),
    presentationDelayEstimate: remainder < -precisionMs
      ? missing('ms', 'Timing remainder exceeds rounding tolerance')
      : measured(Math.max(0, remainder), 'ms', remainder < 0 ? 'event-timing-rounded-remainder-clamped' : 'event-timing-rounded-remainder'),
  };
}

function overlapWithWait(evidence, interaction, tasks) {
  const delay = measuredMetric(interaction, 'inputDelay')?.value;
  if (delay === undefined || !Number.isFinite(interaction.startMs)) return undefined;
  const waitStart = interaction.startMs;
  const waitEnd = waitStart + delay;
  const bounds = [];
  const items = [];
  const transformations = new Map();
  let comparable = 0;
  for (const task of tasks) {
    if (!sameDocument(interaction.context, task.context) || !Number.isFinite(task.startMs) || !Number.isFinite(task.endMs)) continue;
    if (!transformations.has(task.context.clockId)) {
      transformations.set(task.context.clockId, transformClock(evidence, task.context.clockId, interaction.context.clockId));
    }
    const conversion = transformations.get(task.context.clockId);
    if (!conversion) continue;
    comparable++;
    const start = Math.max(waitStart, task.startMs + conversion.offsetMs + conversion.uncertaintyMs);
    const end = Math.min(waitEnd, task.endMs + conversion.offsetMs - conversion.uncertaintyMs);
    if (end > start) {
      bounds.push([start, end]);
      items.push(task);
    }
  }
  return { delay, overlap: intervalUnionMs(bounds), comparable, items };
}

const check = (supports, match, evidence, options = {}) => ({ supports, match, evidence, ...options });

function dominant(groups, config, key, estimate = false) {
  let evaluable = false;
  let ambiguous = false;
  for (const group of groups) {
    for (const event of group.members) {
      const duration = measuredMetric(event, 'duration')?.value;
      const part = measuredMetric(event, key);
      if (!part || !duration) continue;
      const precision = estimate ? (event.data?.precisionMs ?? 8) : 0;
      const threshold = Math.max(config.phaseMs, duration * config.phaseShare);
      if (precision && Math.abs(part.value - threshold) <= precision) {
        ambiguous = true;
        continue;
      }
      evaluable = true;
      if (part.value >= threshold) return check(true, true, [event, ...group.members.filter(member => member !== event)]);
    }
  }
  return check(evaluable && !ambiguous, false, []);
}

const registry = [
  {
    id: 'responsiveness.slow-interaction', category: 'responsiveness', source: source.interactions, version: '1',
    summary: 'A measured laboratory interaction exceeds the duration threshold.',
    checks: ['Inspect the input, processing and presentation timing.'],
    evaluate: ({ groups }, config) => {
      const evaluated = groups.filter(group => measuredMetric(group.representative, 'duration'));
      const matches = evaluated.filter(group => measuredMetric(group.representative, 'duration').value >= config.slowInteractionMs);
      return check(evaluated.length === groups.length, Boolean(matches.length), matches.flatMap(group => group.members));
    },
  },
  ...[
    ['input-delay', 'inputDelay', 'Input delay accounts for most of a measured interaction event.', false],
    ['processing', 'processing', 'Processing accounts for most of a measured interaction event.', false],
    ['presentation', 'presentationDelayEstimate', 'Estimated presentation delay accounts for most of a measured interaction event.', true],
  ].map(([name, key, summary, estimate]) => ({
    id: `responsiveness.${name}-dominant`,
    category: 'responsiveness', source: source.interactions, version: '2', summary,
    checks: ['Inspect the interaction and its supporting timing measurements.'],
    evaluate: ({ groups }, config) => dominant(groups, config, key, estimate),
  })),
  {
    id: 'responsiveness.long-main-task', category: 'responsiveness', source: source.tasks, version: '1',
    summary: 'A renderer main-thread task exceeds the long-task threshold.',
    checks: ['Inspect the task interval and associated CPU or rendering evidence.'],
    evaluate: ({ tasks }, config) => {
      const known = tasks.filter(task => measuredMetric(task, 'duration'));
      const matches = known.filter(task => measuredMetric(task, 'duration').value >= config.longTaskMs);
      return check(known.length === tasks.length, Boolean(matches.length), matches);
    },
  },
  {
    id: 'responsiveness.main-thread-overlap', category: 'responsiveness', source: [...source.tasks, ...source.interactions], version: '2',
    assessment: 'candidate', missing: ['Controlled intervention'],
    summary: 'Observed main-thread tasks overlap the measured input wait and may contribute to it.',
    checks: ['Replay after reducing the overlapping work and compare the same interaction.'],
    evaluate: ({ overlaps, overlapTruncated }, config) => {
      const hit = overlaps.find(({ match }) => match.comparable && match.overlap >= config.taskOverlapMs &&
        match.overlap >= match.delay * config.taskOverlapShare);
      return check(!overlapTruncated && overlaps.some(({ match }) => match.comparable > 0), Boolean(hit),
        hit ? [hit.event, ...hit.group.members, ...hit.match.items] : []);
    },
  },
  {
    id: 'cpu.hot-path', category: 'cpu', source: source.cpu, version: '1',
    summary: 'A function group leads the observed self-sample count in its captured scope.',
    checks: ['Inspect sampled function groups and their configured thread and window.'],
    evaluate: ({ cpu }, config) => {
      const attributed = cpu.filter(item => source.cpu.includes(item.sourceId) &&
        !/^\((?:program|idle|garbage collector)\)$/.test(item.label ?? ''));
      const byThread = Map.groupBy(attributed, item => canonicalJson([item.sourceId, item.context.clockId,
        item.context.targetId, item.context.threadId, item.startMs, item.endMs]));
      const evidence = [];
      for (const group of byThread.values()) {
        const valid = group.filter(item => item.context.threadId && measuredMetric(item, 'selfSamples', 'count'));
        const total = valid.reduce((sum, item) => sum + measuredMetric(item, 'selfSamples', 'count').value, 0);
        if (total < config.cpuMinSamples) continue;
        valid.sort((a, b) => measuredMetric(b, 'selfSamples', 'count').value - measuredMetric(a, 'selfSamples', 'count').value ||
          codepointCompare(a.id, b.id));
        evidence.push(valid[0]);
      }
      return check(Boolean(evidence.length), Boolean(evidence.length), evidence);
    },
  },
  {
    id: 'rendering.layout-work', category: 'rendering', source: source.layout, version: '1',
    summary: 'Observed layout work exceeds the configured duration threshold.',
    checks: ['Inspect the layout interval and its thread or animation-frame scope.'],
    evaluate: ({ layout }, config) => {
      const matches = layout.filter(item => measuredMetric(item, 'duration')?.value >= config.layoutMs);
      return check(layout.every(item => measuredMetric(item, 'duration')), Boolean(matches.length), matches);
    },
  },
  {
    id: 'rendering.forced-layout', category: 'rendering', source: ['browser-loaf'], version: '1',
    summary: 'The browser reported explicit forced style or layout duration.',
    checks: ['Inspect the attributed frame and compare a batched layout control.'],
    evaluate: ({ layout }) => {
      const matches = layout.filter(item => item.data?.forcedLayout === true);
      return check(layout.some(item => item.data?.forcedLayout === false), Boolean(matches.length), matches);
    },
  },
  {
    id: 'network.slow-request', category: 'network', source: source.network, version: '1',
    summary: 'A completed request exceeds the network duration threshold.',
    checks: ['Inspect request timing before attributing delay to the application.'],
    evaluate: ({ network }, config) => {
      const matches = network.filter(item => measuredMetric(item, 'duration')?.value >= config.slowNetworkMs);
      return check(network.every(item => measuredMetric(item, 'duration')), Boolean(matches.length), matches);
    },
  },
  {
    id: 'network.http-error', category: 'network', source: source.network, version: '1',
    summary: 'A request returned an HTTP error status.',
    checks: ['Inspect the recorded HTTP status and check the application behavior.'],
    evaluate: ({ network, httpErrors }) => {
      const matches = (httpErrors.length ? httpErrors : network).filter(item => item.data?.statusCode >= 400 ||
        measuredMetric(item, 'status', 'count')?.value >= 400);
      return check(network.every(item => Number.isInteger(item.data?.statusCode) ||
        measuredMetric(item, 'status', 'count')), Boolean(matches.length), matches);
    },
  },
  {
    id: 'runtime.page-error', category: 'runtime', source: source.runtime, version: '1',
    summary: 'The browser recorded an uncaught page exception during capture.',
    severity: 'critical', checks: ['Check the corresponding functional assertion and generated source location.'],
    evaluate: ({ errors }) => check(true, Boolean(errors.length), errors),
  },
  {
    id: 'application.long-operation', category: 'application', source: source.app, version: '1', optional: true,
    summary: 'An instrumented application operation exceeds the configured duration threshold.',
    checks: ['Inspect the operation and use the recorded application semantics to interpret its spans.'],
    evaluate: ({ app }, config) => {
      const matches = app.filter(item => measuredMetric(item, 'duration')?.value >= config.appOperationMs);
      return check(app.every(item => measuredMetric(item, 'duration')), Boolean(matches.length), matches);
    },
  },
];

const nativeCpuRule = {
  id: 'cpu.native-hot-path', category: 'cpu', source: [cpuSource], version: '1',
  summary: 'A sampled function leads self weight for the main isolate in its native profiling window.',
  checks: ['Inspect weighted stack paths and validate the mechanism with a separate controlled intervention.'],
  evaluate: ({ cpu }, config) => {
    const rows = cpu.filter(item => item.sourceId === cpuSource && !cpuIsStack(item) && !item.data?.special);
    const total = rows.reduce((sum, item) => sum + (measuredMetric(item, 'selfSamples', 'count')?.value ?? 0), 0);
    const winner = rows.toSorted((a, b) => cpuScore(b) - cpuScore(a) || codepointCompare(a.id, b.id))[0];
    const valid = total >= config.cpuMinSamples && winner && cpuScore(winner) > 0;
    return check(Boolean(valid), Boolean(valid), valid ? [winner] : []);
  },
};

const ruleHash = rules => semanticHash(rules.map(({ evaluate: _evaluate, ...definition }) => definition));
const rulesetHash = ruleHash(registry);
const cpuRegistry = [...registry.filter(rule => rule.id !== 'cpu.hot-path'), nativeCpuRule];
const cpuRulesetHash = ruleHash(cpuRegistry);

function collect(evidence) {
  const groups = groupInteractions(observationsOf(evidence, 'interaction', source.interactions));
  const tasks = observationsOf(evidence, 'task', source.tasks).filter(item => item.data?.mainThread === true);
  return {
    groups, tasks,
    cpu: observationsOf(evidence, 'cpu-sample-group', allCpuSources),
    layout: observationsOf(evidence, 'layout', source.layout),
    network: observationsOf(evidence, 'network', source.network),
    httpErrors: observationsOf(evidence, 'http-error', source.network),
    errors: observationsOf(evidence, 'console-error', source.runtime).filter(item => item.data?.uncaught !== false),
    app: observationsOf(evidence, 'app-operation', source.app),
  };
}

function collectOverlaps(evidence, groups, tasks) {
  const byDocument = Map.groupBy(tasks, task => documentKey(task.context));
  const inputDelay = event => measuredMetric(event, 'inputDelay')?.value ?? -1;
  const order = groups.map(group => {
    const event = group.members.reduce((chosen, member) => inputDelay(member) > inputDelay(chosen) ? member : chosen);
    return { group, event };
  }).sort((a, b) => inputDelay(b.event) - inputDelay(a.event) || codepointCompare(a.event.id, b.event.id));
  const overlaps = [];
  for (const { group, event } of order.slice(0, overlapInteractionLimit)) {
    const match = overlapWithWait(evidence, event, byDocument.get(documentKey(event.context)) ?? []);
    if (match) overlaps.push({ group, event, match });
  }
  return { overlaps, overlapTruncated: order.length > overlapInteractionLimit };
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : sorted[middle - 1] + (sorted[middle] - sorted[middle - 1]) / 2;
}

function metricSeries(items, key, units, reducer) {
  const values = items.map(item => measuredMetric(item, key, units)).filter(Boolean);
  if (!values.length) return missing(units, 'No eligible observations with this measurement');
  const methods = new Set(values.map(value => value.method));
  // The method is a comparability dimension; mixing estimators can change the result.
  if (methods.size !== 1) return missing(units, 'Observations use multiple measurement methods');
  return measured(reducer(values.map(item => item.value)), units, `${reducer === median ? 'median' : 'max'}:${values[0].method}`, values.length);
}

function deriveMetrics(run, evidence, inputs, config) {
  const reps = inputs.groups.map(group => group.representative);
  const chosenTasks = inputs.tasks.filter(item => item.sourceId === 'chrome-trace');
  const taskSource = chosenTasks.length ? chosenTasks : inputs.tasks;
  const duration = run.durationMs;
  const networkCoverage = evidence.coverage.find(item => item.sourceId === 'network' && item.adapterVersion === networkAdapterVersion);
  const completedNetwork = metricSeries(inputs.network, 'duration', 'ms', values => Math.max(...values));
  const scopedNetwork = networkCoverage?.droppedCount === 0 && Boolean(networkCoverage.interval) &&
    networkCoverage.limits?.requestCount === inputs.network.length;
  const hasCompleteDurations = !networkCoverage || (scopedNetwork && networkCoverage.status === 'complete' &&
    inputs.network.every(item => item.data?.lifecycle === 'finished'));
  const hasCompleteStatuses = !networkCoverage || (scopedNetwork && (networkCoverage.status === 'complete' ||
    (networkCoverage.reasons.length === 1 && networkCoverage.reasons[0] === 'NETWORK_IN_FLIGHT_AT_WINDOW_END')) &&
    inputs.network.every(item => Number.isInteger(item.data?.statusCode)));
  const scopedCount = (items, sources, method) => items.length || coverageOf(evidence, sources) === 'complete'
    ? measured(items.length, 'count', method)
    : missing('count', 'Source does not cover this count');
  const metrics = {
    'scenario.duration.median': Number.isFinite(duration) && duration >= 0
      ? measured(duration, 'ms', 'recorded-scenario-wall-time', 1)
      : missing('ms', 'Scenario wall time was not recorded'),
    'runtime.pageError.count': scopedCount(inputs.errors, source.runtime, 'observed-uncaught-page-exceptions'),
    'network.httpError.count': networkCoverage && hasCompleteStatuses
      ? measured(inputs.httpErrors.length, 'count', 'observed-http-error-responses')
      : hasCompleteStatuses ? scopedCount(inputs.httpErrors.length ? inputs.httpErrors :
        inputs.network.filter(item => item.data?.statusCode >= 400), source.network, 'observed-http-error-responses')
        : missing('count', 'Network response coverage is incomplete'),
    'network.duration.max': hasCompleteDurations ? completedNetwork : missing('ms', 'Network lifecycle coverage is incomplete'),
    ...(networkCoverage ? {
      'network.duration.completed.max': completedNetwork,
      ...Object.fromEntries([
        ['network.failed.observed.count', 'failed'],
        ['network.cancelled.observed.count', 'cancelled'],
        ['network.pending.observed.count', 'in-flight-at-window-end'],
      ].map(([metricId, state]) => [metricId, networkCoverage.interval ?
        measured(inputs.network.filter(item => item.data?.lifecycle === state).length, 'count', 'observed-cdp-network-lifecycle') :
        missing('count', 'Network workload window is unverified')])),
    } : {}),
    'tasks.longMain.count': scopedCount(taskSource.filter(item => measuredMetric(item, 'duration')?.value >= config.longTaskMs),
      source.tasks, `observed-long-tasks:${taskSource[0]?.sourceId ?? 'no-events'}`),
  };
  for (const metric of interactionReportMetrics) {
    metrics[`interaction.${metric}.median`] = metricSeries(reps, metric, 'ms', median);
    metrics[`interaction.${metric}.max`] = metricSeries(reps, metric, 'ms', values => Math.max(...values));
  }
  return metrics;
}

export function analyze(run, evidence, { focus = 'auto', thresholds = {}, rulesEnabled = true } = {}) {
  if (!categories.has(focus) || typeof rulesEnabled !== 'boolean' || !thresholds || typeof thresholds !== 'object' || Array.isArray(thresholds) ||
      Object.entries(thresholds).some(([key, value]) => !Object.hasOwn(defaults, key) ||
      !Number.isFinite(value) || value < 0 || (key.endsWith('Share') && value > 1))) {
    throw evidenceError('INVALID_ARGUMENT', 'Invalid analyzer configuration');
  }
  if (run.runId !== evidence.runId) throw evidenceError('UNSAFE_ARTIFACT', 'Evidence belongs to another run');
  const config = { ...defaults, ...thresholds };
  const inputs = collect(evidence);
  if (rulesEnabled && (focus === 'auto' || focus === 'responsiveness')) {
    Object.assign(inputs, collectOverlaps(evidence, inputs.groups, inputs.tasks));
  }
  const findings = [];
  const rules = [];
  const hasNativeCpu = evidence.coverage.some(item => item.sourceId === cpuSource);
  const selectedRules = hasNativeCpu ? cpuRegistry : registry;
  for (const rule of rulesEnabled ? selectedRules : []) {
    if (focus !== 'auto' && focus !== rule.category) continue;
    const sourceCoverage = coverageOf(evidence, rule.source);
    const coverage = rule.optional && sourceCoverage === 'unavailable' ? 'not-applicable' : sourceCoverage;
    const evaluated = rule.evaluate(inputs, config);
    const outcome = evaluated.match ? 'match' :
      coverage === 'not-applicable' ? 'not-applicable' :
        coverage === 'complete' && evaluated.supports ? 'no-match' : 'inconclusive';
    rules.push({ ruleId: rule.id, outcome, coverage });
    if (outcome !== 'match') continue;
    const unique = [...new Map(evaluated.evidence.map(item => [item.id, item])).values()];
    const selected = unique.slice(0, 64).map(item => evidenceRef(evidence, item));
    findings.push({
      id: `finding-${semanticHash([run.runId, rule.id, selected])}`,
      ruleId: rule.id, ruleVersion: rule.version, category: rule.category, assessment: rule.assessment ?? 'observed',
      severity: rule.severity ?? 'warning', summary: rule.summary, evidence: selected,
      missingEvidence: [...(rule.missing ?? []), ...(unique.length > selected.length ? ['Evidence references truncated'] : [])],
      suggestedChecks: rule.checks,
    });
  }
  findings.sort((a, b) => knownSeverity.indexOf(a.severity) - knownSeverity.indexOf(b.severity) ||
    codepointCompare(a.ruleId, b.ruleId) || codepointCompare(a.id, b.id));
  const body = {
    schemaVersion: 1, analyzerVersion, rulesetHash: hasNativeCpu ? cpuRulesetHash : rulesetHash, configurationHash: semanticHash({ focus, thresholds: config, rulesEnabled }), runId: run.runId,
    status: run.status === 'failed' ? 'failed' : run.status === 'completed' && evidence.coverage.length &&
      !rules.some(rule => rule.outcome === 'inconclusive') ? 'complete' : 'partial',
    metrics: deriveMetrics(run, evidence, inputs, config), findings, coverage: evidence.coverage,
    artifactIds: (run.artifacts ?? []).map(artifact => artifact.id).sort(codepointCompare),
    limitations: [
      'Event Timing reflects the recorded threshold and workload. Field INP requires other data.',
      'CPU samples estimate attributed work within their recorded interval.',
      ...(!rulesEnabled ? ['Rules are disabled by the analysis configuration.'] : []),
      ...(inputs.overlapTruncated ? ['Overlap analysis is limited to the 256 interactions with the largest measured input delay.'] : []),
      ...(rules.some(rule => rule.outcome === 'inconclusive') ? ['Some rules lack sufficient source coverage.'] : []),
    ],
    rules,
  };
  return validatePersistedReport({ ...body, semanticHash: semanticHash(body) });
}

const queries = {
  'interaction.breakdown': { sources: source.interactions, parameters: ['windowStartMs', 'windowEndMs', 'interactionId'],
    select: inputs => inputs.groups.map(group => ({ ...publicObservation(group.representative),
      eventIds: group.members.slice(0, 100).map(item => item.id), eventCount: group.members.length })) },
  'tasks.overlap': { sources: [...source.tasks, ...source.interactions], parameters: ['windowStartMs', 'windowEndMs', 'interactionId', 'threadId'],
    select: (inputs, evidence, params) => {
      const groups = inputs.groups.map(group => ({
        ...group, members: group.members.filter(event => rowMatches(event, params, 'tasks.overlap')),
      })).filter(group => group.members.length);
      const tasks = inputs.tasks.filter(task => !params.threadId || params.threadId === task.context.threadId);
      return collectOverlaps(evidence, groups, tasks).overlaps.map(({ event, match }) => {
        return { ...publicObservation(event), taskIds: match.items.slice(0, 100).map(task => task.id),
          overlapMs: match.comparable ? match.overlap : null, overlappingTasks: match.items.length, comparableTasks: match.comparable };
      });
    } },
  'cpu.topFunctions': { sources: allCpuSources, parameters: ['windowStartMs', 'windowEndMs', 'threadId', 'topK'],
    select: inputs => topCpu(inputs.cpu.filter(item => !cpuIsStack(item))) },
  'cpu.callStacks': { sources: [cpuSource], parameters: ['threadId', 'topK'],
    select: inputs => topCpu(inputs.cpu.filter(cpuIsStack)) },
  'timeline.window': { sources: [], parameters: ['windowStartMs', 'windowEndMs', 'threadId', 'clockId'], select: (_inputs, evidence) => evidence.observations.map(publicObservation) },
  'network.slowest': { sources: source.network, parameters: ['windowStartMs', 'windowEndMs', 'topK'],
    select: inputs => inputs.network.toSorted((a, b) => (measuredMetric(b, 'duration')?.value ?? -1) -
      (measuredMetric(a, 'duration')?.value ?? -1) || codepointCompare(a.id, b.id)).map(publicObservation) },
  'runtime.errors': { sources: source.runtime, parameters: ['windowStartMs', 'windowEndMs'], select: inputs => inputs.errors.map(publicObservation) },
  'layout.events': { sources: source.layout, parameters: ['windowStartMs', 'windowEndMs', 'threadId'], select: inputs => inputs.layout.map(publicObservation) },
  'app.operations': { sources: source.app, parameters: ['windowStartMs', 'windowEndMs'], select: inputs => inputs.app.map(publicObservation) },
};

function validateQuery(query, parameters, limit, cursor) {
  if (!query || !parameters || typeof parameters !== 'object' || Array.isArray(parameters) ||
      !Number.isSafeInteger(limit) || limit < 1 || limit > 1000 ||
      (cursor !== undefined && (typeof cursor !== 'string' || cursor.length > 200))) {
    throw evidenceError('INVALID_ARGUMENT', 'Invalid evidence query arguments');
  }
  for (const [key, value] of Object.entries(parameters)) {
    const valid = query.parameters.includes(key) && (
      key === 'topK' ? Number.isSafeInteger(value) && value >= 1 && value <= 1000 :
      key === 'interactionId' ? Number.isSafeInteger(value) && value >= 0 ||
        typeof value === 'string' && /^[a-zA-Z0-9._:-]{1,128}$/.test(value) :
      key === 'threadId' || key === 'clockId' ? typeof value === 'string' && /^[a-zA-Z0-9._:-]{1,128}$/.test(value) :
      Number.isFinite(value) && Math.abs(value) <= 3_600_000);
    if (!valid) throw evidenceError('INVALID_ARGUMENT', 'Unsupported evidence query parameter');
  }
  const { windowStartMs, windowEndMs } = parameters;
  if ((windowStartMs === undefined) !== (windowEndMs === undefined) ||
      windowStartMs !== undefined && (windowEndMs <= windowStartMs || windowEndMs - windowStartMs > 120_000)) {
    throw evidenceError('INVALID_ARGUMENT', 'Provide a positive query window no larger than 120 seconds');
  }
}

function rowMatches(item, params, queryId) {
  if (params.clockId && item.context.clockId !== params.clockId) return false;
  if (params.threadId && queryId !== 'tasks.overlap' && item.context.threadId !== params.threadId) return false;
  if (params.interactionId !== undefined && String(item.data?.interactionId) !== String(params.interactionId)) return false;
  if (params.windowStartMs === undefined) return true;
  return item.startMs !== undefined && item.startMs < params.windowEndMs && (item.endMs === undefined || item.endMs === item.startMs
    ? item.startMs >= params.windowStartMs : item.endMs > params.windowStartMs);
}

export function queryEvidence(evidence, queryId, parameters = {}, { limit = 50, cursor } = {}) {
  const query = Object.hasOwn(queries, queryId) ? queries[queryId] : undefined;
  validateQuery(query, parameters, limit, cursor);
  const scope = semanticHash([semanticHash(evidence), queryId, parameters]);
  if (queryId === 'timeline.window' && parameters.windowStartMs !== undefined && !parameters.clockId && evidence.clocks.length > 1) {
    throw evidenceError('INVALID_ARGUMENT', 'A timeline window requires a clockId when several clock domains exist');
  }
  if (queryId === 'cpu.topFunctions' && parameters.windowStartMs !== undefined &&
      evidence.observations.some(item => item.sourceId === cpuSource)) {
    throw evidenceError('UNSUPPORTED_CAPABILITY', 'Main-isolate CPU metrics cover the entire native profile window');
  }
  const matches = query.select(collect(evidence), evidence, parameters)
    .filter(item => rowMatches(item, parameters, queryId));
  const rows = matches.slice(0, parameters.topK ?? evidence.observations.length);
  const coverage = evidence.coverage.filter(item => !query.sources.length || query.sources.includes(item.sourceId))
    .map(({ sourceId, adapterVersion, status, scope: sourceScope, observedCount, droppedCount, pendingCount, reasons, limits, interval }) =>
      ({ sourceId, adapterVersion, status, scope: sourceScope, observedCount, droppedCount,
        ...(sourceId === frameSource ? { interval, limits, reasons } : {}),
        ...(adapterVersion === networkAdapterVersion && sourceId === 'network' ? {
          pendingCount, reasons, requestCount: limits?.requestCount, finishedCount: limits?.finishedCount,
          responseCount: limits?.responseCount, scopePolicy: limits?.scopePolicy,
        } : {}) }));
  const coverageStatus = queryId === 'tasks.overlap' && rows.length === overlapInteractionLimit ? 'partial' :
    query.sources.length ? coverageOf(evidence, query.sources) :
    evidence.coverage.length ? 'partial' : 'unavailable';
  return pageEvidenceRows({ queryId, sourceVersion: '1', coverage, coverageStatus, rows, scope, cursor, limit,
    ...(coverageStatus === 'complete' && matches.length === rows.length ? {} : { header: { totalKnown: false } }),
  });
}
