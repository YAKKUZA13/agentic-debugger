import { semanticHash } from '../evidence/index.mjs';
import { groupInteractions } from './interactions.mjs';
import { eventPrecisionMs, eventThresholdMs, longTaskThresholdMs, observerVersion } from './metric-registry.mjs';

const eventMethods = {
  duration: 'event-timing-rounded',
  inputDelay: 'event-timing-processingStart-minus-startTime',
  processing: 'event-timing-processingEnd-minus-processingStart',
  presentationDelayEstimate: 'event-timing-rounded-remainder',
};

function valid(sample, unit, method) {
  return sample?.status === 'measured' && sample.unit === unit && sample.method === method &&
    Number.isFinite(sample.value) && sample.value >= 0;
}

function readEvents(rows, metricId) {
  const [, component, estimator] = metricId.split('.');
  if (rows.some(row => {
    const { metrics, data } = row;
    return row.kind !== 'interaction' || !Number.isSafeInteger(data?.interactionId) || data.interactionId < 0 ||
      data.precisionMs !== eventPrecisionMs || !valid(metrics.duration, 'ms', eventMethods.duration) ||
      metrics.duration.value < eventThresholdMs || metrics.duration.value % eventPrecisionMs !== 0 ||
      !valid(metrics.inputDelay, 'ms', eventMethods.inputDelay) || !valid(metrics.processing, 'ms', eventMethods.processing);
  })) return undefined;
  const representatives = groupInteractions(rows.filter(row => row.data.interactionId > 0))
    .map(group => group.representative);
  if (representatives.some(({ metrics }) => {
    if (!valid(metrics[component], 'ms', eventMethods[component])) return true;
    if (component !== 'presentationDelayEstimate') return false;
    const remainder = metrics.duration.value - metrics.inputDelay.value - metrics.processing.value;
    return remainder < -eventPrecisionMs / 2 || metrics[component].value !== Math.max(0, remainder);
  })) return undefined;
  const ordered = representatives.sort((a, b) => a.metrics[component].value - b.metrics[component].value);
  const mid = Math.floor(ordered.length / 2);
  const value = estimator === 'max' ? ordered.at(-1)?.metrics[component].value
    : ordered.length ? (ordered[mid].metrics[component].value + ordered[Math.floor((ordered.length - 1) / 2)].metrics[component].value) / 2
      : undefined;
  return { value, rows: ordered };
}

export function assessObserverMetric(result, { evidence, manifest }, coverage, definition, captureStratum, buildScope) {
  const [sourceId] = definition.sourceIds;
  const runtime = sourceId === 'runtime';
  const event = sourceId === 'event-timing';
  const { interval, scope, limits } = coverage;
  const reject = (reason, eligibility = 'ineligible') => ({ ...result, eligibility, reasons: [reason] });
  const clock = evidence.clocks.find(item => item.clockId === interval?.clockId);
  if (coverage.adapterVersion !== observerVersion || coverage.droppedCount !== 0 ||
      limits?.windowDefinition !== definition.requiredWindow || !scope.targetId || scope.threadId ||
      !interval || interval.startMs !== 0 || !Number.isFinite(interval.endMs) || interval.endMs <= 0 ||
      !Number.isFinite(manifest.durationMs) || interval.endMs + 2 < manifest.durationMs ||
      !Number.isSafeInteger(limits.maxEntries) || limits.maxEntries < 1 ||
      clock?.nativeUnit !== 'ms' || (runtime
        ? scope.documentId || interval.clockId !== 'runtime' || clock.method !== 'uncaught-page-error-count' || clock.status !== 'verified'
        : !scope.documentId || interval.clockId !== scope.documentId || clock.method !== 'document-performance-now' ||
          !Number.isFinite(clock.timeOrigin) || !Number.isFinite(clock.captureStartNative) || clock.captureStartNative < 0 ||
          limits.thresholdMs !== (event ? eventThresholdMs : longTaskThresholdMs) ||
          (event && limits.precisionMs !== eventPrecisionMs))) {
    return reject('OBSERVER_WINDOW_OR_SCOPE_UNVERIFIED');
  }
  const rows = evidence.observations.filter(item => item.sourceId === sourceId);
  if (rows.length !== coverage.observedCount || rows.length > limits.maxEntries || rows.some(item =>
    item.context.targetId !== scope.targetId || item.context.documentId !== scope.documentId ||
    item.context.threadId || item.context.clockId !== interval.clockId || (runtime
      ? item.startMs !== undefined || item.endMs !== undefined
      : !Number.isFinite(item.startMs) || !Number.isFinite(item.endMs) || item.startMs < 0 ||
        item.startMs >= interval.endMs || Math.abs(item.endMs - item.startMs - item.metrics.duration?.value) > 0.001))) {
    return reject('OBSERVER_SAMPLE_SCOPE_OR_COUNT_MISMATCH');
  }
  if (!runtime && rows.some(item => item.endMs + (event ? eventPrecisionMs / 2 : 0) > interval.endMs)) {
    return reject('OBSERVER_SAMPLE_CROSSES_WINDOW', 'partial-estimate');
  }

  let measured;
  if (runtime) {
    if (rows.some(item => item.kind !== 'console-error' || item.data?.uncaught !== true ||
        !valid(item.metrics.count, 'count', 'cdp-runtime-exception-thrown') || item.metrics.count.value !== 1)) {
      return reject('INVALID_RUNTIME_ERROR_MEASUREMENT');
    }
    measured = { value: rows.length, rows };
  } else if (event) {
    measured = readEvents(rows, definition.metricId);
    if (!measured) return reject('INVALID_EVENT_TIMING_MEASUREMENT');
  } else {
    if (rows.some(item => item.kind !== 'task' || item.data?.mainThread !== true ||
        !valid(item.metrics.duration, 'ms', definition.method) || item.metrics.duration.value < longTaskThresholdMs)) {
      return reject('INVALID_LONG_TASK_MEASUREMENT');
    }
    const durations = rows.map(item => item.metrics.duration.value);
    const value = definition.estimator === 'count' ? rows.length : definition.estimator === 'sum'
      ? durations.reduce((sum, duration) => sum + duration, 0) : Math.max(...durations);
    measured = { value, rows };
  }

  if (measured.rows.length < definition.minimumSamples || !Number.isFinite(measured.value)) {
    return { ...reject('OBSERVER_INSUFFICIENT_SAMPLES', 'unavailable'), sampleCount: measured.rows.length };
  }
  return {
    ...result, eligibility: 'eligible', quality: 'derived', reasons: [], value: measured.value,
    sampleCount: measured.rows.length, method: definition.method, estimator: definition.estimator,
    windowId: 'window-' + semanticHash([manifest.runId, scope, interval]),
    scope: { runId: manifest.runId, ...buildScope, ...scope, clockId: interval.clockId },
    captureFingerprint: 'capture-' + semanticHash([captureStratum, manifest.captureMode,
      sourceId, coverage.adapterVersion, clock.method, limits]),
    limitations: event ? ['Observed positive interaction IDs only. Event Timing is thresholded at 16 ms and rounded to 8 ms.']
      : runtime ? ['Target exception notifications received during the action and settle window.']
        : ['Observed main-document tasks of at least 50 ms, wholly inside the observer window.'],
    evidenceRefs: measured.rows.slice(-3).map(row => ({ artifactId: evidence.artifactId, observationId: row.id })),
  };
}
