import { measured, normalizedArtifactId, observationId } from './evidence/index.mjs';

export const frameSource = 'browser-raf';
export const frameVersion = '1';
export const frameWindow = 'workload-actions-and-settle';
export const frameClockMethod = 'document-animation-frame-timestamp';
export const frameIntervalMethod = 'adjacent-animation-frame-callbacks';
export const maxFrameIntervals = 1500;

// Serialized into the existing private top-level observer world.
export function startFrameProbe({ maxIntervals, maxDurationMs, sampleEvery }) {
  const start = performance.now();
  const visibility = document.visibilityState;
  const samples = [];
  let previous;
  let observed = 0;
  let invalid = 0;
  let sampledOut = 0;
  let dropped = 0;
  let pending;
  let timer;
  let result;

  function stop(reason = '') {
    if (result) return result;
    if (pending !== undefined) cancelAnimationFrame(pending);
    clearTimeout(timer);
    document.removeEventListener('visibilitychange', visibilityChanged, true);
    const end = performance.now();
    result = { start, end, visibility, samples, observed, invalid, sampledOut, dropped,
      reason: reason || (end - start >= maxDurationMs ? 'FRAME_DURATION_LIMIT' : '') };
    return result;
  }

  function visibilityChanged(event) {
    if (event.isTrusted && document.visibilityState !== 'visible') stop('FRAME_VISIBILITY_INTERRUPTED');
  }

  function tick(timestamp) {
    pending = undefined;
    if (document.visibilityState !== 'visible') return stop('FRAME_VISIBILITY_INTERRUPTED');
    if (performance.now() - start >= maxDurationMs) return stop('FRAME_DURATION_LIMIT');
    // A callback queued before the left boundary is not a valid interval endpoint.
    if (!Number.isFinite(timestamp) || timestamp < 0 || (previous !== undefined && timestamp <= previous)) {
      invalid++;
      previous = undefined;
    } else if (timestamp >= start) {
      if (previous !== undefined) {
        observed++;
        if (observed > maxIntervals) {
          dropped++;
          return stop('FRAME_INTERVAL_LIMIT');
        }
        if ((observed - 1) % sampleEvery === 0) samples.push([previous, timestamp, observed]);
        else sampledOut++;
      }
      previous = timestamp;
    }
    pending = requestAnimationFrame(tick);
  }

  if (visibility !== 'visible') stop('FRAME_VISIBILITY_INTERRUPTED');
  else {
    document.addEventListener('visibilitychange', visibilityChanged, true);
    pending = requestAnimationFrame(tick);
    timer = setTimeout(() => stop('FRAME_DURATION_LIMIT'), maxDurationMs);
  }
  return stop;
}

export function frameDuration(start, end, precisionDigits) {
  const duration = end - start;
  return precisionDigits === 'native' ? duration : Number(duration.toFixed(precisionDigits));
}

export function normalizeFrameEvidence(runId, targetId, documents, settings, interrupted) {
  const coverage = [];
  const observations = [];
  const clocks = [];
  for (const { documentId, timeOrigin, state } of documents.segments) {
    const frame = state?.frame;
    if (!frame) continue;
    const clockId = `raf-${documentId}`;
    const scope = { documentId, targetId };
    const interval = { startMs: frame.start, endMs: frame.end, clockId };
    const reasons = [
      ...(frame.reason ? [frame.reason] : []),
      ...(frame.invalid ? ['FRAME_INVALID_TIMESTAMPS'] : []),
      ...(settings.sampleEvery > 1 ? ['FRAME_INTERVAL_SUBSAMPLING'] : []),
      ...(interrupted ? ['FRAME_WORKLOAD_INTERRUPTED'] : []),
      ...(documents.gaps.length || documents.segments.length !== 1 ? ['FRAME_DOCUMENT_DISCONTINUITY'] : []),
    ];
    coverage.push({
      sourceId: frameSource, adapterVersion: frameVersion, status: reasons.length ? 'partial' : 'complete',
      scope, interval, observedCount: frame.samples.length,
      // After a gap or early stop, the total number of unobserved intervals is unknown.
      ...(!reasons.length && { droppedCount: 0 }), reasons,
      limits: { ...settings, windowDefinition: frameWindow, visibility: frame.visibility,
        observedIntervals: frame.observed, invalidTimestamps: frame.invalid, sampledOut: frame.sampledOut,
        knownDropped: frame.dropped, nativeTimestampResolution: 'unknown' },
    });
    clocks.push({ clockId, nativeUnit: 'ms', status: 'unverified', method: frameClockMethod, timeOrigin });
    for (const [startMs, endMs, ordinal] of frame.samples) {
      observations.push({
        id: observationId(runId, frameSource, `${documentId}:${ordinal}`), kind: 'frame', sourceId: frameSource,
        context: { ...scope, clockId }, startMs, endMs,
        metrics: { duration: measured(frameDuration(startMs, endMs, settings.precisionDigits), 'ms', frameIntervalMethod) },
        data: { ordinal }, sourceRefs: [{ artifactId: normalizedArtifactId(runId) }],
      });
    }
  }
  if (!coverage.length) coverage.push({
    sourceId: frameSource, adapterVersion: frameVersion, status: 'unavailable', scope: { targetId },
    observedCount: 0, reasons: ['FRAME_DOCUMENT_EVIDENCE_MISSING'],
  });
  return { coverage, observations, clocks };
}

export function summarizeFrameIntervals(durations, elapsedMs, thresholdMs) {
  const sorted = [...durations].sort((a, b) => a - b);
  const count = sorted.length;
  const nearestRank = percentile => sorted[Math.ceil(percentile * count / 100) - 1];
  return {
    'frame.raf.interval.count': count,
    'frame.raf.interval.p50': nearestRank(50),
    'frame.raf.interval.p95': nearestRank(95),
    'frame.raf.interval.p99': nearestRank(99),
    'frame.raf.interval.max': sorted.at(-1),
    'frame.raf.rate': count ? 1000 * count / elapsedMs : undefined,
    'frame.raf.overThreshold.count': thresholdMs === undefined ? undefined :
      durations.filter(duration => duration > thresholdMs).length,
  };
}
