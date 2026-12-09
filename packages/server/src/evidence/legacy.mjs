import Ajv from 'ajv';
import schema from './legacy-v1.schema.json' with { type: 'json' };
import { evidenceError, measured, missing, normalizeEvidence, normalizedArtifactId, observationId, semanticHash } from './index.mjs';

const validateSnapshot = new Ajv({ strict: true, strictRequired: false, ownProperties: true }).compile(schema);
const knownMetricNames = new Set(['models.requested', 'input.handlerWait', 'input.toFrame', 'worker.output', 'duration']);

function legacyMetrics(measurements) {
  return Object.fromEntries(Object.entries(measurements).map(([name, value]) => [
    knownMetricNames.has(name) ? name : `appMetric-${semanticHash(name).slice(0, 24)}`,
    value.status === 'measured'
      ? measured(value.value, value.unit, 'legacy-snapshot-v1')
      : missing(value.unit, 'Legacy producer did not supply a measurement', value.status),
  ]));
}

function validateInterval(interval) {
  const { startedAt, endedAt, durationMs, state } = interval;
  const valid = state === 'running' ? endedAt === null && durationMs === null :
    endedAt !== null && endedAt >= startedAt && durationMs !== null && durationMs >= 0 &&
      Math.abs(durationMs - (endedAt - startedAt)) <= 0.00001;
  if (!valid) throw evidenceError('INVALID_ARGUMENT', 'Legacy Snapshot v1 contains an invalid interval');
}

export function importLegacySnapshot(runId, snapshot, { originalOperationId, sourceId = 'legacy-snapshot' } = {}) {
  if (!validateSnapshot(snapshot)) throw evidenceError('INVALID_ARGUMENT', 'Invalid legacy Snapshot v1');
  if (!['legacy-snapshot', 'webmcp-snapshot'].includes(sourceId)) throw evidenceError('INVALID_ARGUMENT', 'Unknown snapshot producer');
  if (originalOperationId !== undefined &&
      (typeof originalOperationId !== 'string' || !originalOperationId.length || originalOperationId.length > 256 || snapshot.operations.length !== 1)) {
    throw evidenceError('INVALID_ARGUMENT', 'An original operation ID requires exactly one operation');
  }
  const sourceArtifact = normalizedArtifactId(runId);
  const clockId = sourceId === 'legacy-snapshot' ? 'legacy-monotonic' : 'webmcp-monotonic';
  const starts = [...snapshot.operations.flatMap(operation => [operation.startedAt, ...operation.spans.map(span => span.startedAt)]),
    ...snapshot.signals.map(signal => signal.at)];
  const start = starts.length ? Math.min(...starts) : 0;
  const knownIds = new Set();
  const observations = [];
  function intervalObservation(item, kind, stableKey, locator, originalId, parentObservationId) {
    validateInterval(item);
    return {
      id: observationId(runId, sourceId, stableKey), kind, sourceId, context: { clockId },
      startMs: item.startedAt - start,
      ...(item.endedAt === null ? {} : { endMs: item.endedAt - start }),
      label: item.name, metrics: {
        ...legacyMetrics(item.measurements ?? {}),
        duration: item.durationMs === null ? missing('ms', 'Legacy operation had not settled') :
          measured(item.durationMs, 'ms', 'legacy-operation-boundaries'),
      },
      sourceRefs: [{ artifactId: sourceArtifact, locator },
        ...(parentObservationId ? [{ artifactId: sourceArtifact, observationId: parentObservationId }] : [])],
      data: {
        originalOperationId: originalId, state: item.state, nativeStartMs: item.startedAt,
        ...(item.endedAt === null ? {} : { nativeEndMs: item.endedAt }),
      },
    };
  }
  for (const [operationIndex, operation] of snapshot.operations.entries()) {
    const originalId = originalOperationId ?? operation.id;
    if (knownIds.has(originalId)) throw evidenceError('INVALID_ARGUMENT', 'Duplicate legacy operation ID');
    knownIds.add(originalId);
    const item = intervalObservation(operation, 'app-operation', ['operation', originalId], `operation:${operationIndex}`, originalId);
    observations.push(item);
    for (const [spanIndex, span] of operation.spans.entries()) {
      if (span.startedAt < operation.startedAt || (operation.endedAt !== null &&
          (span.endedAt === null || span.endedAt > operation.endedAt))) {
        throw evidenceError('INVALID_ARGUMENT', 'Legacy span lies outside its parent operation');
      }
      observations.push(intervalObservation(span, 'app-span', ['span', originalId, spanIndex],
        `span:${operationIndex * 32 + spanIndex}`, originalId, item.id));
    }
  }
  for (const [index, signal] of snapshot.signals.entries()) {
    observations.push({
      id: observationId(runId, sourceId, ['signal', index]), kind: 'mark', sourceId, context: { clockId },
      startMs: signal.at - start, label: signal.name, metrics: legacyMetrics(signal.measurements),
      sourceRefs: [{ artifactId: sourceArtifact, locator: `signal:${index}` }],
      data: { nativeStartMs: signal.at },
    });
  }
  const droppedCount = Object.values(snapshot.dropped).reduce((sum, count) => sum + count, 0);
  if (!Number.isSafeInteger(droppedCount)) throw evidenceError('INVALID_ARGUMENT', 'Legacy drop counts exceed finite integer range');
  return normalizeEvidence({
    runId, observations,
    coverage: [{
      sourceId, adapterVersion: '1', status: 'partial', scope: {},
      observedCount: observations.length, droppedCount, limits: snapshot.dropped,
      reasons: ['Legacy snapshot retains only its bounded recorder history', 'Legacy clock is not synchronized to the browser capture'],
    }],
    clocks: [{
      clockId, nativeUnit: 'ms', timeOrigin: snapshot.clock.timeOrigin, captureStartNative: start,
      status: 'unverified', method: 'legacy-recorder-clock',
    }],
  });
}
