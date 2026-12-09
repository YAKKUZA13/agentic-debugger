import { phaseKinds } from '../scenario.mjs';
import { phaseMedianPattern, phaseSource, phaseTiming, phaseVersion } from '../phase-metrics.mjs';
import { cpuCaptureProfile, cpuMaxDurationMs, cpuSource } from '../cpu-profile.mjs';
import { frameSource, frameVersion, frameWindow } from '../frame-collector.mjs';
import { captureModes } from '../trace-capture.mjs';

export const networkWindow = 'workload-actions-and-settle';
export const networkDurationMethod = 'cdp-request-to-loading-finished';
const comparisonPolicy = 'matching-capture-stratum';
const network = {
  version: '1', sourceIds: Object.freeze(['network']), scopeKind: 'target',
  requiredWindow: networkWindow, comparisonPolicy,
};

const frames = [
  ['interval.p50', 'ms', 'nearest-rank-50', 2],
  ['interval.p95', 'ms', 'nearest-rank-95', 20],
  ['interval.p99', 'ms', 'nearest-rank-99', 100],
  ['interval.max', 'ms', 'maximum', 1],
  ['interval.count', 'count', 'count', 0],
  ['rate', 'hz', 'interval-count-per-observed-second', 1],
  ['overThreshold.count', 'count', 'strictly-over-configured-threshold', 1],
].map(([suffix, unit, estimator, minimumSamples]) => Object.freeze({
  metricId: `frame.raf.${suffix}`, unit, estimator, minimumSamples, version: frameVersion,
  sourceIds: Object.freeze([frameSource]), scopeKind: 'document', requiredWindow: frameWindow,
  method: `visible-raf-scheduling-intervals:${estimator}`, comparisonPolicy,
}));

const scenarioDuration = Object.freeze({
  metricId: 'scenario.duration', version: phaseVersion, unit: 'ms',
  method: phaseTiming.scenario, estimator: 'elapsed',
  sourceIds: Object.freeze([phaseSource]), scopeKind: 'run',
  requiredWindow: 'typed-scenario', minimumSamples: 1, comparisonPolicy,
});
const phaseMedian = Object.freeze({
  ...scenarioDuration, metricId: 'phase.PHASE_ID.duration.median',
  method: phaseTiming.phase, estimator: 'median-of-completed-workload-phases', requiredWindow: 'workload-phase',
  metricIdPattern: phaseMedianPattern.source,
});

export const interactionReportMetrics = Object.freeze(['duration', 'inputDelay', 'processing', 'presentationDelayEstimate']);
export const runtimeWindow = 'workload-actions-and-settle-runtime-receipts';
export const observerWindow = 'main-document-observer-capture';
export const observerVersion = '2';
export const longTaskThresholdMs = 50;
export const eventThresholdMs = 16;
export const eventPrecisionMs = 8;

const browserMetrics = [
  ['runtime.pageError.count', 'count', 'runtime', 'observed-uncaught-page-exceptions', 'count', 0],
  ['tasks.longMain.count', 'count', 'long-task', 'performance-observer-longtask', 'count', 0],
  ['tasks.longMain.total', 'ms', 'long-task', 'performance-observer-longtask', 'sum', 0],
  ['tasks.longMain.max', 'ms', 'long-task', 'performance-observer-longtask', 'maximum', 1],
  ...interactionReportMetrics.flatMap(metric => ['median', 'max'].map(estimator => [
    `interaction.${metric}.${estimator}`, 'ms', 'event-timing', 'longest-observed-entry-per-interaction', estimator, 1,
  ])),
].map(([metricId, unit, source, method, estimator, minimumSamples]) => Object.freeze({
  metricId, unit, sourceIds: Object.freeze([source]), method, estimator, minimumSamples,
  version: '1', requiredWindow: source === 'runtime' ? runtimeWindow : observerWindow,
  scopeKind: source === 'runtime' ? 'target' : 'document', comparisonPolicy,
}));

const definitions = Object.freeze([
  Object.freeze({
    ...network, metricId: 'network.duration.max', unit: 'ms',
    method: `max:${networkDurationMethod}`, estimator: 'maximum', minimumSamples: 1,
  }),
  Object.freeze({
    ...network, metricId: 'network.httpError.count', unit: 'count',
    method: 'observed-http-error-responses', estimator: 'count', minimumSamples: 0,
  }),
  Object.freeze({
    metricId: 'cpu.sample.weight', version: '1', unit: 'ms',
    method: 'cdp-time-deltas-excluding-pseudo-samples', estimator: 'sum',
    sourceIds: Object.freeze([cpuSource]), scopeKind: 'target-thread',
    requiredWindow: 'native-cpu-profile', minimumSamples: 10, comparisonPolicy,
  }),
  ...frames,
  ...browserMetrics,
  scenarioDuration,
]);
const byId = new Map(definitions.map(definition => [definition.metricId, definition]));
export const eligibilityMetricIds = Object.freeze([...byId.keys()]);
export const metricDefinition = metricId => byId.get(metricId) ??
  (phaseMedianPattern.test(metricId) ? { ...phaseMedian, metricId } : undefined);

const reportOnly = [
  { metricId: 'scenario.duration.median', unit: 'ms', estimator: 'recorded-wall-time', sourceIds: ['run-manifest'],
    reason: 'Historical per-run elapsed time. The median for a series is computed separately.' },
];

export function metricPlanIssue(definition, { scenario, captureProfile }) {
  const [source] = definition.sourceIds;
  if (source === cpuSource && (captureProfile !== cpuCaptureProfile || scenario.measurement.maxCaptureMs > cpuMaxDurationMs)) {
    return 'METRIC_CPU_PROFILE_REQUIRED';
  }
  if (source === frameSource && (!scenario.measurement.frames || scenario.measurement.frames.sampleEvery !== 1 ||
      (definition.metricId === 'frame.raf.overThreshold.count' && scenario.measurement.frames.thresholdMs === undefined))) {
    return 'METRIC_FRAME_PROBE_REQUIRED';
  }
  if (source === phaseSource) {
    const match = phaseMedianPattern.exec(definition.metricId);
    if (scenario.schemaVersion !== 2 ||
        (match && !scenario.phases.some(phase => phase.id === match[1] && phase.kind === 'workload'))) {
      return 'METRIC_PHASE_REQUIRED';
    }
  }
  if (['event-timing', 'long-task', frameSource].includes(source) &&
      scenario.steps.some(step => ['reload', 'navigate'].includes(step.action))) return 'METRIC_DOCUMENT_WINDOW_REQUIRED';
}

export function metricCatalog(captureUnavailableReason) {
  return {
    schemaVersion: 1,
    phaseStages: phaseKinds,
    metrics: [
      ...[...definitions, phaseMedian].map(definition => ({
        ...definition, verification: 'registered',
        captureProfiles: definition.sourceIds.includes(cpuSource) ? [cpuCaptureProfile] : [...captureModes],
        captureStatus: captureUnavailableReason ? 'unavailable' : 'experimental',
        ...(captureUnavailableReason && { reason: captureUnavailableReason }),
      })),
      ...reportOnly.map(item => ({ ...item, verification: 'not-verifiable' })),
    ],
  };
}
