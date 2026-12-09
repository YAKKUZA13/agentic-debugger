import { createHash } from 'node:crypto';
import Ajv from 'ajv';
import schema from './evidence-v1.schema.json' with { type: 'json' };

const ajv = new Ajv({ strict: true, strictRequired: false, allowUnionTypes: true, ownProperties: true });
const validateEvidence = ajv.compile(schema);
const validateReport = ajv.compile({ $ref: `${schema.$id}#/definitions/report` });

export function evidenceError(code, message) {
  return Object.assign(new Error(message), { code });
}

export function codepointCompare(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

export function canonicalJson(value) {
  return JSON.stringify(value, (_key, item) => {
    if (typeof item === 'number' && !Number.isFinite(item)) {
      throw evidenceError('INVALID_ARGUMENT', 'JSON contains a nonfinite number');
    }
    if (item && typeof item === 'object' && !Array.isArray(item)) {
      return Object.fromEntries(Object.keys(item).sort(codepointCompare).map(key => [key, item[key]]));
    }
    return item;
  });
}

export function hashBytes(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

export function semanticHash(value) {
  return hashBytes(canonicalJson(value));
}

export function normalizedArtifactId(runId) {
  return `artifact-${semanticHash([runId, 'normalized-evidence-v1'])}`;
}

export function observationId(runId, sourceId, stableKey) {
  return `obs-${semanticHash([runId, sourceId, stableKey])}`;
}

export function measured(value, unit, method, sampleCount) {
  if (!Number.isFinite(value)) throw evidenceError('INVALID_ARGUMENT', 'Metric value must be finite');
  return { status: 'measured', value, unit, method, ...(sampleCount === undefined ? {} : { sampleCount }) };
}

export function missing(unit, reason, status = 'unavailable') {
  return { status, unit, reason };
}

export function compareObservations(left, right) {
  return codepointCompare(left.context.clockId, right.context.clockId)
    || (left.startMs ?? Infinity) - (right.startMs ?? Infinity)
    || codepointCompare(left.id, right.id);
}

function assertSchema(validate, value, message) {
  if (!validate(value)) {
    const first = validate.errors[0];
    throw evidenceError('INVALID_ARGUMENT', `${message} at ${first.instancePath || '/'} (${first.keyword})`);
  }
}

function assertDistinct(list, getId, message) {
  const distinct = new Set(list.map(getId));
  if (list.length !== distinct.size) throw evidenceError('INVALID_ARGUMENT', message);
  return distinct;
}

export function normalizeEvidence({ runId, observations = [], coverage = [], clocks = [] }) {
  const artifactId = normalizedArtifactId(runId);
  const evidence = { schemaVersion: 1, runId, artifactId, observations, coverage, clocks };
  assertSchema(validateEvidence, evidence, 'Invalid Evidence v1');
  const observationIds = assertDistinct(observations, item => item.id, 'Duplicate observation IDs');
  const clockIds = assertDistinct(clocks, item => item.clockId, 'Duplicate clock IDs');
  const clocksById = new Map(clocks.map(clock => [clock.clockId, clock]));
  const sourceIds = new Set(coverage.map(item => item.sourceId));
  for (const clock of clocks) {
    if (clock.referenceClockId && (!clockIds.has(clock.referenceClockId) || clock.clockId === clock.referenceClockId)) {
      throw evidenceError('INVALID_ARGUMENT', 'Invalid clock reference');
    }
    const seen = new Set([clock.clockId]);
    let ref = clocksById.get(clock.referenceClockId);
    while (ref) {
      if (seen.has(ref.clockId)) throw evidenceError('INVALID_ARGUMENT', 'Cyclic clock mapping');
      seen.add(ref.clockId);
      ref = clocksById.get(ref.referenceClockId);
    }
  }
  for (const item of observations) {
    if (!sourceIds.has(item.sourceId) || !clockIds.has(item.context.clockId) || item.endMs < item.startMs) {
      throw evidenceError('INVALID_ARGUMENT', 'Observation has an invalid source, clock or interval');
    }
    if (item.sourceRefs.some(ref => ref.artifactId === artifactId && ref.observationId && !observationIds.has(ref.observationId))) {
      throw evidenceError('INVALID_ARGUMENT', 'Unknown normalized observation reference');
    }
  }
  for (const item of coverage) {
    if (item.interval && (!clockIds.has(item.interval.clockId) || item.interval.endMs < item.interval.startMs)) {
      throw evidenceError('INVALID_ARGUMENT', 'Coverage has an invalid clock or interval');
    }
  }
  return {
    ...evidence,
    observations: [...observations].sort(compareObservations),
    coverage: [...coverage].sort((a, b) => codepointCompare(canonicalJson(a), canonicalJson(b))),
    clocks: [...clocks].sort((a, b) => codepointCompare(a.clockId, b.clockId)),
  };
}

export function validatePersistedEvidence(evidence) {
  assertSchema(validateEvidence, evidence, 'Invalid Evidence v1');
  const normalized = normalizeEvidence(evidence);
  if (evidence.artifactId !== normalized.artifactId) throw evidenceError('UNSAFE_ARTIFACT', 'Evidence artifact ID does not match the run');
  return normalized;
}

export function validatePersistedReport(report) {
  assertSchema(validateReport, report, 'Invalid Report v1');
  const { semanticHash: digest, ...body } = report;
  if (digest !== undefined && digest !== semanticHash(body)) {
    throw evidenceError('UNSAFE_ARTIFACT', 'Report semantic hash does not match its content');
  }
  return report;
}

const visibleDataFields = new Set([
  'interactionId', 'precisionMs', 'mainThread', 'statusCode', 'forcedLayout',
  'generatedLine', 'generatedColumn', 'pid', 'tid', 'trackId', 'inputDelayMs', 'clamped',
  'scriptId', 'stackDepth', 'special',
]);

const visibleNetworkStates = new Set(['finished', 'failed', 'cancelled', 'redirected',
  'in-flight-at-window-end', 'clock-unknown', 'websocket-handshake']);
const visibleNetworkTypes = new Set(['Document', 'Stylesheet', 'Image', 'Media', 'Font', 'Script', 'XHR', 'Fetch',
  'EventSource', 'WebSocket', 'Preflight', 'Ping', 'Other']);

export function publicObservation({ label, data, ...observation }, { functionNames = false } = {}) {
  const safeData = Object.fromEntries(Object.entries(data ?? {}).filter(([key, value]) =>
    visibleDataFields.has(key) && (typeof value === 'boolean' || typeof value === 'number')));
  if (observation.sourceId === 'browser-raf' && Number.isSafeInteger(data?.ordinal)) safeData.ordinal = data.ordinal;
  if (observation.sourceId === 'network') {
    if (/^(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)$/.test(data?.method)) safeData.method = data.method;
    if (visibleNetworkStates.has(data?.lifecycle)) safeData.lifecycle = data.lifecycle;
    if (visibleNetworkTypes.has(data?.resourceType)) safeData.resourceType = data.resourceType;
    if (typeof data?.responseAtMs === 'number') safeData.responseAtMs = data.responseAtMs;
    for (const field of ['servedFromCache', 'fromServiceWorker']) {
      if (data?.[field] === true) safeData[field] = true;
    }
  }
  if (observation.sourceId === 'cdp-cpu' && functionNames && data?.profileRole === 'stack') {
    try {
      const frames = JSON.parse(data.stackFrames);
      if (Array.isArray(frames) && frames.length <= 8 && frames.every(frame => typeof frame === 'string' &&
        /^(?:[a-zA-Z_$][a-zA-Z0-9_$.]{0,47}|\((?:root|anonymous|program|idle|garbage collector)\))$/.test(frame) &&
        !/secret|token|password|credential|(?:[A-Za-z0-9]{28})/i.test(frame))) safeData.frames = frames;
    } catch { /* Corrupt or unsupported stack preview remains private. */ }
  }
  const safeFunction = typeof label === 'string' && label.length <= 64 &&
    /^(?:[a-zA-Z_$][a-zA-Z0-9_$.]*|\((?:anonymous|program|idle|garbage collector)\))$/.test(label) &&
    !/secret|token|password|credential|(?:[A-Za-z0-9]{28})/i.test(label);
  return {
    ...observation,
    ...(Object.keys(safeData).length ? { data: safeData } : {}),
    ...(functionNames && ['perfetto-cpu', 'cdp-cpu'].includes(observation.sourceId) && safeFunction ? { label } : {}),
  };
}
