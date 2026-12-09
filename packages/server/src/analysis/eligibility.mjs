import { assessObserverMetric } from './observer-metrics.mjs';
import { assessPhaseWindow, phaseClock, phaseSource } from '../phase-metrics.mjs';
import {
  frameClockMethod, frameDuration, frameIntervalMethod, frameSource, frameVersion, frameWindow,
  maxFrameIntervals, summarizeFrameIntervals,
} from '../frame-collector.mjs';
import { networkAdapterVersion } from '../network-collector.mjs';
import { buildTrust } from '../evidence/build-identity.mjs';
import { cpuArtifactId, cpuIsStack, cpuSource, cpuVersion } from '../cpu-profile.mjs';
import { semanticHash } from '../evidence/index.mjs';
import { metricDefinition, networkDurationMethod, networkWindow } from './metric-registry.mjs';

export { eligibilityMetricIds } from './metric-registry.mjs';

function environmentStratum(environment) {
  // Perfetto imports occur after the network interval. An import succeeding on only one arm must
  // not invalidate otherwise matching browser observations.
  const { perfettoVersion: _perfetto, ...capture } = environment ?? {};
  return capture;
}

export { environmentStratum };

function buildScope(manifest) {
  return manifest.buildBinding ? { buildId: manifest.buildBinding.pin.buildId, scenarioHash: manifest.scenarioHash } : {};
}

function runWindow(entry, coverage) {
  const { manifest, evidence } = entry;
  const interval = coverage.interval;
  const clock = evidence.clocks.find(item => item.clockId === interval?.clockId);
  if (!interval || !['2', networkAdapterVersion].includes(coverage.adapterVersion) || coverage.limits?.windowDefinition !== networkWindow ||
      !Number.isFinite(interval.startMs) || !Number.isFinite(interval.endMs) || interval.startMs < 0 ||
      !Number.isFinite(manifest.durationMs) || manifest.durationMs <= 0 ||
      interval.endMs <= interval.startMs || interval.endMs - interval.startMs + 2 < manifest.durationMs) {
    return { reason: 'WORKLOAD_WINDOW_UNVERIFIED' };
  }
  if (!clock || clock.nativeUnit !== 's' || clock.status !== 'verified' || clock.method !== 'cdp-renderer-timeticks' ||
      !Number.isFinite(clock.captureStartNative) || clock.captureStartNative < 0) {
    return { reason: 'NATIVE_CLOCK_UNVERIFIED' };
  }
  if (!coverage.scope.targetId || coverage.scope.documentId || coverage.scope.threadId) return { reason: 'SCOPE_MISMATCH' };
  return {
    interval, scope: { runId: manifest.runId, ...buildScope(manifest), targetId: coverage.scope.targetId, clockId: interval.clockId },
    windowId: 'window-' + semanticHash([manifest.runId, coverage.scope, interval]),
  };
}

function addMetric(result, entry, sourceRows, window, definition, coverage) {
  const { metricId } = result;
  const { interval, scope } = window;
  const lifecycle = coverage.adapterVersion === networkAdapterVersion;
  if (sourceRows.some(item => item.context.targetId !== scope.targetId || item.context.clockId !== scope.clockId ||
      item.context.documentId || item.context.threadId ||
      !Number.isFinite(item.startMs) ||
      (!(lifecycle && item.data?.lifecycle === 'in-flight-at-window-end' && item.endMs === undefined) &&
        (!Number.isFinite(item.endMs) || item.endMs < item.startMs)))) {
    return { ...result, eligibility: 'ineligible', reasons: ['OBSERVATION_SCOPE_OR_CLOCK_MISMATCH'] };
  }
  const inWindow = sourceRows.filter(item => item.kind === 'network' && item.startMs >= interval.startMs && item.startMs < interval.endMs);
  if (lifecycle && (inWindow.length !== coverage.limits?.requestCount ||
      inWindow.filter(item => item.data?.lifecycle === 'in-flight-at-window-end').length !== coverage.pendingCount)) {
    return { ...result, eligibility: 'ineligible', reasons: ['SOURCE_SAMPLE_COUNT_MISMATCH'] };
  }
  if (inWindow.some(item => item.endMs > interval.endMs || item.data?.loadingFailed ||
      (lifecycle && metricId === 'network.duration.max' && item.data?.lifecycle !== 'finished'))) {
    return { ...result, eligibility: 'partial-estimate', reasons: ['REQUESTS_INCOMPLETE_IN_WINDOW'] };
  }

  let rows;
  let value;
  if (metricId === 'network.duration.max') {
    if (inWindow.length < definition.minimumSamples) return { ...result, reasons: ['NO_COMPLETED_REQUEST_SAMPLES'] };
    if (inWindow.some(item => {
      const sample = item.metrics.duration;
      return sample?.unit !== definition.unit || sample.status !== 'measured' ||
        sample.method !== networkDurationMethod || !Number.isFinite(sample.value) || sample.value < 0 ||
        Math.abs(sample.value - (item.endMs - item.startMs)) > 0.001;
    })) return { ...result, eligibility: 'ineligible', reasons: ['INVALID_DURATION_MEASUREMENT'] };
    const max = inWindow.reduce((acc, item) => item.metrics.duration.value > acc.metrics.duration.value ? item : acc);
    rows = [max];
    value = max.metrics.duration.value;
  } else {
    if (inWindow.some(item => !Number.isInteger(item.data?.statusCode) ||
        (lifecycle && (!Number.isFinite(item.data.responseAtMs) || item.data.responseAtMs < item.startMs ||
          item.data.responseAtMs >= interval.endMs ||
          (item.data.lifecycle !== 'finished' && item.data.responseAtMs > (item.endMs ?? Infinity)) ||
          item.metrics.status?.status !== 'measured' || item.metrics.status?.method !== 'cdp-response-status' ||
          item.metrics.status?.unit !== 'count' || item.metrics.status?.value !== item.data.statusCode ||
          item.data.statusCode < 100 || item.data.statusCode > 599)))) {
      return { ...result, eligibility: 'partial-estimate', reasons: ['MISSING_HTTP_STATUS'] };
    }
    const errorRows = inWindow.filter(item => item.data.statusCode >= 400);
    rows = errorRows.slice(0, 3);
    value = errorRows.length;
  }
  return {
    ...result,
    quality: 'derived', eligibility: 'eligible', reasons: [], limitations: ['CDP target scope only'],
    value, sampleCount: inWindow.length,
    evidenceRefs: rows.map(item => ({ artifactId: entry.evidence.artifactId, observationId: item.id })),
  };
}

function assessCpu(result, entry, coverage, definition) {
  const { manifest, evidence } = entry;
  const { interval, scope } = coverage;
  const clock = evidence.clocks.find(item => item.clockId === interval?.clockId);
  const { samples, sampledUs, specialUs, gapUs, samplingIntervalUs } = coverage.limits ?? {};
  const rawId = cpuArtifactId(manifest.runId);
  if (!manifest.artifacts.some(item => item.id === rawId && item.kind === 'cpu-profile') ||
      coverage.adapterVersion !== cpuVersion || !scope.targetId || !scope.threadId || !interval ||
      clock?.status !== 'verified' || clock.nativeUnit !== 'us' || clock.method !== 'cdp-profiler-profile-clock' ||
      !Number.isFinite(interval.startMs) || !Number.isFinite(interval.endMs) || interval.endMs <= interval.startMs ||
      !Number.isFinite(manifest.durationMs) || (interval.endMs - interval.startMs) + 2 < manifest.durationMs) {
    return { ...result, eligibility: 'ineligible', reasons: ['CPU_WINDOW_OR_SCOPE_UNVERIFIED'] };
  }
  if (![samples, sampledUs, specialUs, gapUs, samplingIntervalUs].every(value => Number.isFinite(value) && value >= 0) ||
      !Number.isSafeInteger(samples) || samples < definition.minimumSamples || sampledUs <= 0 || specialUs > sampledUs ||
      Math.abs(sampledUs + gapUs - (interval.endMs - interval.startMs) * 1000) > 1 ||
      gapUs > Math.max(5 * samplingIntervalUs, sampledUs / 10)) {
    return { ...result, eligibility: 'partial-estimate', reasons: ['CPU_SAMPLE_WINDOW_INCOMPLETE'] };
  }
  const rows = evidence.observations.filter(item => item.sourceId === cpuSource);
  const functions = rows.filter(item => !cpuIsStack(item));
  const validMeasurement = (sample, unit, method) => sample?.unit === unit && sample.status === 'measured' &&
    sample.method === method && Number.isFinite(sample.value) && sample.value >= 0;
  const self = item => item.metrics.selfWeight.value * 1000;
  if (rows.length !== coverage.observedCount || rows.some(item => item.context.targetId !== scope.targetId ||
      item.context.threadId !== scope.threadId || item.context.clockId !== interval.clockId ||
      item.startMs !== interval.startMs || item.endMs !== interval.endMs) ||
      functions.some(({ metrics }) => !validMeasurement(metrics.selfWeight, definition.unit, 'cdp-time-deltas-self') ||
        !validMeasurement(metrics.selfSamples, 'count', 'cdp-sampled-leaf-count') ||
        !Number.isSafeInteger(metrics.selfSamples.value)) ||
      functions.reduce((value, item) => value + item.metrics.selfSamples.value, 0) !== samples ||
      !(Math.abs(functions.reduce((value, item) => value + self(item), 0) - sampledUs) < 1) ||
      !(Math.abs(functions.reduce((value, item) => value + (item.data?.special ? self(item) : 0), 0) - specialUs) < 1)) {
    return { ...result, eligibility: 'ineligible', reasons: ['CPU_SAMPLE_SCOPE_OR_WEIGHT_MISMATCH'] };
  }
  return {
    ...result, quality: 'sampled', eligibility: 'eligible', reasons: [],
    value: (sampledUs - specialUs) / 1000, sampleCount: samples,
    method: definition.method, estimator: definition.method,
    windowId: 'window-' + semanticHash([manifest.runId, scope, interval]),
    scope: { runId: manifest.runId, ...buildScope(manifest), ...scope, clockId: interval.clockId },
    sourceRefs: [...result.sourceRefs, { artifactId: rawId }],
    captureFingerprint: 'capture-' + semanticHash([environmentStratum(manifest.environment), manifest.captureMode,
      cpuVersion, samplingIntervalUs, clock.method]),
    limitations: ['Sampled main-isolate weight in the native profile window, excluding profiler pseudo-frames'],
  };
}

function assessFrames(result, { manifest, evidence }, coverage, definition) {
  const { interval, scope, limits = {} } = coverage;
  const { precisionDigits, thresholdMs, maxIntervals, maxDurationMs } = limits;
  const clock = evidence.clocks.find(item => item.clockId === interval?.clockId);
  const invalid = reason => ({ ...result, eligibility: 'ineligible', reasons: [reason] });
  if (coverage.adapterVersion !== frameVersion || limits.windowDefinition !== frameWindow ||
      limits.visibility !== 'visible' || limits.sampleEvery !== 1 || coverage.droppedCount !== 0 ||
      limits.invalidTimestamps !== 0 || limits.sampledOut !== 0 || limits.knownDropped !== 0 ||
      !scope.targetId || !scope.documentId || scope.threadId || !interval ||
      interval.clockId !== `raf-${scope.documentId}` || clock?.method !== frameClockMethod ||
      clock.nativeUnit !== 'ms' || !Number.isFinite(clock.timeOrigin) ||
      !Number.isFinite(interval.startMs) || !Number.isFinite(interval.endMs) ||
      interval.startMs < 0 || interval.endMs <= interval.startMs ||
      !Number.isSafeInteger(maxIntervals) || maxIntervals < 1 || maxIntervals > maxFrameIntervals ||
      !Number.isSafeInteger(maxDurationMs) || maxDurationMs < 1 || maxDurationMs > 60_000 ||
      interval.endMs - interval.startMs >= maxDurationMs ||
      !Number.isFinite(manifest.durationMs) || interval.endMs - interval.startMs + 2 < manifest.durationMs ||
      (precisionDigits !== 'native' && ![0, 1, 2, 3].includes(precisionDigits)) ||
      (thresholdMs !== undefined && (!Number.isFinite(thresholdMs) || thresholdMs <= 0 || thresholdMs > 60_000))) {
    return invalid('FRAME_WINDOW_OR_SCOPE_UNVERIFIED');
  }
  const rows = evidence.observations.filter(item => item.sourceId === frameSource)
    .sort((left, right) => left.startMs - right.startMs);
  if (rows.length !== coverage.observedCount || rows.length !== limits.observedIntervals ||
      rows.length > maxIntervals || rows.some((item, index) => {
        const sample = item.metrics.duration;
        return item.kind !== 'frame' || item.context.targetId !== scope.targetId ||
          item.context.documentId !== scope.documentId || item.context.threadId ||
          item.context.clockId !== interval.clockId || item.data?.ordinal !== index + 1 ||
          !Number.isFinite(item.startMs) || !Number.isFinite(item.endMs) ||
          item.startMs < interval.startMs || item.endMs > interval.endMs || item.endMs <= item.startMs ||
          (index > 0 && rows[index - 1].endMs !== item.startMs) ||
          sample?.status !== 'measured' || sample.unit !== 'ms' || sample.method !== frameIntervalMethod ||
          sample.value !== frameDuration(item.startMs, item.endMs, precisionDigits);
      })) return invalid('FRAME_SAMPLE_SCOPE_OR_COUNT_MISMATCH');

  const based = {
    ...result, sampleCount: rows.length, method: definition.method, estimator: definition.estimator,
    scope: { runId: manifest.runId, ...buildScope(manifest), ...scope, clockId: interval.clockId },
    windowId: 'window-' + semanticHash([manifest.runId, scope, interval]),
    captureFingerprint: 'capture-' + semanticHash([environmentStratum(manifest.environment), manifest.captureMode,
      frameVersion, maxIntervals, maxDurationMs, precisionDigits, thresholdMs, limits.sampleEvery, frameWindow]),
    quality: 'derived', limitations: ['Visible main-document scheduling intervals. Native timestamp resolution is unknown.'],
  };
  if (rows.length < definition.minimumSamples) return { ...based, reasons: ['FRAME_INSUFFICIENT_INTERVALS'] };
  const elapsed = rows.length ? rows.at(-1).endMs - rows[0].startMs : 0;
  const value = summarizeFrameIntervals(rows.map(item => item.metrics.duration.value), elapsed, thresholdMs)[definition.metricId];
  if (!Number.isFinite(value)) return { ...based, reasons: ['FRAME_THRESHOLD_REQUIRED'] };
  const example = definition.unit === 'ms' ? rows.find(item => item.metrics.duration.value === value) : rows[0];
  return {
    ...based, eligibility: 'eligible', value, reasons: [],
    evidenceRefs: example ? [{ artifactId: evidence.artifactId, observationId: example.id }] : [],
  };
}

export function assessMetric(entry, metricId) {
  const { manifest, report, evidence, functional } = entry;
  const definition = metricDefinition(metricId);
  const sourceId = definition?.sourceIds[0];
  const result = {
    runId: manifest.runId, metricId, definitionVersion: definition?.version ?? 'unregistered',
    eligibility: 'unavailable', ...(definition?.unit ?? report?.metrics?.[metricId]?.unit
      ? { unit: definition?.unit ?? report.metrics[metricId].unit } : {}),
    requiredSources: definition?.sourceIds ?? [],
    ...(definition && { definitionHash: semanticHash(definition) }),
    sourceCoverageRefs: [], sourceRefs: [], evidenceRefs: [], limitations: [],
  };
  if (manifest.buildBinding && buildTrust(manifest.buildBinding) !== 'verified') {
    return { ...result, eligibility: 'ineligible', reasons: ['BUILD_IDENTITY_UNVERIFIED'] };
  }
  if (functional !== 'pass' || !['completed', 'partial'].includes(manifest.status)) {
    return { ...result, eligibility: 'ineligible', reasons: ['WORKLOAD_OR_ASSERTION_FAILED'] };
  }
  if (!definition) return { ...result, reasons: ['METRIC_DEFINITION_UNREGISTERED'] };
  if (!evidence || evidence.runId !== manifest.runId || !manifest.artifacts?.some(
    item => item.kind === 'evidence' && item.id === evidence.artifactId,
  )) return { ...result, reasons: ['IMMUTABLE_EVIDENCE_MISSING'] };
  const coverageRows = evidence.coverage.filter(item => item.sourceId === sourceId);
  const proven = {
    ...result, sourceRefs: [{ artifactId: evidence.artifactId }],
    sourceCoverageRefs: coverageRows.length ? [{ artifactId: evidence.artifactId, sourceId }] : [],
  };
  if (!coverageRows.length || coverageRows.every(item => item.status === 'unavailable')) {
    return { ...proven, reasons: ['REQUIRED_SOURCE_UNAVAILABLE'] };
  }
  if (coverageRows.every(item => item.status === 'not-applicable')) {
    return { ...proven, eligibility: 'not-applicable', reasons: ['SOURCE_NOT_APPLICABLE'] };
  }
  if (sourceId === frameSource && coverageRows.length !== 1) {
    return { ...proven, eligibility: 'partial-estimate', reasons: ['FRAME_DOCUMENT_DISCONTINUITY'] };
  }
  if (coverageRows.length !== 1) return { ...proven, eligibility: 'ineligible', reasons: ['SOURCE_SCOPE_AMBIGUOUS'] };
  const [coverage] = coverageRows;
  const lifecycle = sourceId === 'network' && coverage.adapterVersion === networkAdapterVersion;
  const pendingOnly = lifecycle && coverage.pendingCount > 0 && coverage.status === 'partial' &&
    coverage.reasons.length === 1 && coverage.reasons[0] === 'NETWORK_IN_FLIGHT_AT_WINDOW_END';
  if ((coverage.status !== 'complete' && !pendingOnly) || coverage.droppedCount > 0 ||
      (lifecycle && coverage.droppedCount !== 0)) {
    return { ...proven, eligibility: 'partial-estimate',
      reasons: sourceId === frameSource && coverage.reasons.length ? coverage.reasons : ['REQUIRED_SOURCE_PARTIAL'],
      ...(sourceId === frameSource && { sampleCount: coverage.observedCount }),
      ...(coverage.droppedCount > 0 ? { missingSamples: coverage.droppedCount } : {}) };
  }
  if (sourceId === frameSource) return assessFrames(proven, entry, coverage, definition);
  if (sourceId === phaseSource) {
    const sample = assessPhaseWindow(manifest, evidence, coverage, metricId, entry.phasePlan);
    if (!sample) return { ...proven, eligibility: 'ineligible', reasons: ['SCENARIO_WINDOW_UNVERIFIED'] };
    return {
      ...proven, eligibility: 'eligible', quality: 'derived', reasons: [], value: sample.value,
      sampleCount: sample.sampleCount, method: definition.method, estimator: definition.estimator,
      scope: { runId: manifest.runId, ...buildScope(manifest), clockId: phaseClock },
      windowId: 'window-' + semanticHash([manifest.runId, metricId, sample.interval]),
      captureFingerprint: 'capture-' + semanticHash([environmentStratum(manifest.environment), manifest.captureMode,
        manifest.scenarioHash, definition.version, definition.method]),
      evidenceRefs: sample.refs.map(row => ({ artifactId: evidence.artifactId, observationId: row.id })),
    };
  }
  if (sourceId === cpuSource) return assessCpu(proven, entry, coverage, definition);
  if (['runtime', 'long-task', 'event-timing'].includes(sourceId)) {
    return assessObserverMetric(proven, entry, coverage, definition, environmentStratum(manifest.environment), buildScope(manifest));
  }
  const window = runWindow(entry, coverage);
  if (window.reason) return { ...proven, eligibility: 'ineligible', reasons: [window.reason] };
  const { scope, windowId } = window;
  const based = {
    ...proven, scope, windowId, method: definition.method, estimator: definition.method,
    captureFingerprint: 'capture-' + semanticHash([
      environmentStratum(manifest.environment), manifest.captureMode,
      sourceId, coverage.adapterVersion,
      lifecycle ? { maxEntries: coverage.limits.maxEntries, windowDefinition: coverage.limits.windowDefinition,
        scopePolicy: coverage.limits.scopePolicy } : coverage.limits, coverage.interval.clockId,
    ]),
  };
  const rows = evidence.observations.filter(item => item.sourceId === sourceId);
  if (rows.length !== coverage.observedCount) return { ...based, eligibility: 'ineligible', reasons: ['SOURCE_SAMPLE_COUNT_MISMATCH'] };
  return addMetric(based, entry, rows, window, definition, coverage);
}
