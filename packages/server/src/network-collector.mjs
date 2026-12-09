import { networkDurationMethod, networkWindow } from './analysis/metric-registry.mjs';
import { measured, normalizedArtifactId, observationId, semanticHash } from './evidence/index.mjs';

export const networkAdapterVersion = '3';
const clockId = 'cdp-network';
const validTime = value => Number.isFinite(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER / 1000;
const validStatus = status => Number.isInteger(status) && status >= 100 && status <= 599;
const resourceTypes = new Set(['Document', 'Stylesheet', 'Image', 'Media', 'Font', 'Script', 'XHR', 'Fetch',
  'EventSource', 'WebSocket', 'Preflight', 'Ping', 'Other']);

export function createNetworkCollector(cdp, runId, targetId, maxEntries, disconnectedEvent) {
  const pending = new Map();
  const excluded = new Set();
  const records = [];
  const anomalies = new Set();
  const unmatched = [];
  const trace = [];
  let droppedCount = 0;
  let outOfScopeCount = 0;
  let eventCount = 0;
  let firstMarker;
  let lastMarker;
  let startMarkerOrder;
  let endMarkerOrder;
  const sessionId = cdp.id();

  // Capture only fixed event names, native times and run-local fingerprints of opaque CDP IDs.
  function sample(name, requestId, timestamp, status, redirect) {
    eventCount++;
    if (trace.length < 24) trace.push([name,
      requestId ? semanticHash([runId, requestId]).slice(0, 12) : null,
      validTime(timestamp) ? timestamp : null, validStatus(status) ? status : null, Boolean(redirect)]);
  }

  function response(leg, timestamp, payload, type) {
    if (!validTime(timestamp)) anomalies.add('NETWORK_CLOCK_UNKNOWN');
    else if (!validStatus(payload?.status) || timestamp < leg.start || leg.responseAt !== undefined) {
      anomalies.add('NETWORK_MALFORMED_LIFECYCLE');
    } else {
      leg.responseAt = timestamp;
      leg.statusCode = payload.status;
      if (resourceTypes.has(type)) leg.type = type;
      if (payload.fromDiskCache === true || payload.fromPrefetchCache === true) leg.cache = true;
      if (payload.fromServiceWorker === true) leg.serviceWorker = true;
      if (payload.mimeType === 'text/event-stream') leg.type = 'EventSource';
    }
  }

  function finish(id, leg, timestamp, state, bytes) {
    pending.delete(id);
    if (!validTime(timestamp)) anomalies.add('NETWORK_CLOCK_UNKNOWN');
    // Chrome can report network completion just before the renderer observes the headers.
    else if (timestamp < (state === 'finished' ? leg.start : leg.responseAt ?? leg.start)) {
      anomalies.add('NETWORK_MALFORMED_LIFECYCLE');
    }
    else {
      leg.end = timestamp;
      leg.state = state;
      if (state === 'finished' && Number.isFinite(bytes) && bytes >= 0) leg.bytes = bytes;
    }
  }

  function start(id, timestamp, request, type) {
    if (!validTime(timestamp)) {
      anomalies.add('NETWORK_CLOCK_UNKNOWN');
      return;
    }
    const websocket = type === 'WebSocket';
    let supported = websocket;
    if (!websocket && typeof request?.url === 'string') {
      try { supported = ['https:', 'http:'].includes(new URL(request.url).protocol); }
      catch { anomalies.add('NETWORK_MALFORMED_LIFECYCLE'); }
    } else if (!websocket) anomalies.add('NETWORK_MALFORMED_LIFECYCLE');
    if (!supported) {
      outOfScopeCount++;
      if (excluded.size < maxEntries) excluded.add(id);
      return;
    }
    if (records.length >= maxEntries) {
      droppedCount++;
      if (excluded.size < maxEntries) excluded.add(id);
      return;
    }
    const leg = { start: timestamp, type: resourceTypes.has(type) ? type : 'Other',
      ...(websocket || /^(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)$/.test(request.method)
        ? { method: websocket ? 'GET' : request.method } : {}) };
    pending.set(id, leg);
    records.push(leg);
  }

  const handlers = {
    requestWillBeSent(id, leg, { timestamp, request, redirectResponse, type }) {
      if (leg && !redirectResponse) {
        anomalies.add('NETWORK_MALFORMED_LIFECYCLE');
        return;
      }
      if (redirectResponse && leg) {
        response(leg, timestamp, redirectResponse);
        finish(id, leg, timestamp, 'redirected');
      } else if (redirectResponse && !excluded.has(id)) recordUnmatched(timestamp);
      excluded.delete(id);
      start(id, timestamp, request, type);
    },
    responseReceived(id, leg, { timestamp, response: payload, type }) {
      if (leg) response(leg, timestamp, payload, type);
      else if (!excluded.has(id)) recordUnmatched(timestamp);
    },
    loadingFinished(id, leg, { timestamp, encodedDataLength }) {
      if (leg) finish(id, leg, timestamp, 'finished', encodedDataLength);
      else if (!excluded.delete(id)) recordUnmatched(timestamp);
    },
    loadingFailed(id, leg, { timestamp, canceled }) {
      if (leg) finish(id, leg, timestamp, canceled === true ? 'cancelled' : 'failed');
      else if (!excluded.delete(id)) recordUnmatched(timestamp);
    },
    requestServedFromCache(_id, leg) {
      if (leg) leg.cache = true;
    },
    webSocketWillSendHandshakeRequest(id, leg, { timestamp }) {
      if (leg) anomalies.add('NETWORK_MALFORMED_LIFECYCLE');
      else start(id, timestamp, undefined, 'WebSocket');
    },
    webSocketHandshakeResponseReceived(id, leg, { timestamp, response: payload }) {
      if (!leg) recordUnmatched(timestamp);
      else {
        response(leg, timestamp, payload);
        finish(id, leg, timestamp, 'websocket-handshake');
      }
    },
  };

  function recordUnmatched(timestamp) {
    if (!validTime(timestamp)) anomalies.add('NETWORK_CLOCK_UNKNOWN');
    else if (unmatched.length < maxEntries) unmatched.push(timestamp);
    else anomalies.add('NETWORK_UNMATCHED_EVENTS_TRUNCATED');
  }

  const listeners = Object.entries(handlers).map(([name, handle]) => {
    const listener = (event = {}) => {
      if (!event || (event.sessionId !== undefined && event.sessionId !== sessionId) ||
          (event.targetId !== undefined && event.targetId !== targetId)) {
        anomalies.add('NETWORK_OWNERSHIP_UNVERIFIED');
        return;
      }
      const { requestId, timestamp, redirectResponse } = event;
      if (typeof requestId !== 'string' || requestId.length < 1 || requestId.length > 128) {
        anomalies.add('NETWORK_MALFORMED_LIFECYCLE');
        return;
      }
      sample(name, requestId, timestamp, (redirectResponse ?? event.response)?.status, redirectResponse);
      handle(requestId, pending.get(requestId), event);
    };
    cdp.on('Network.' + name, listener);
    return ['Network.' + name, listener];
  });
  const disconnected = () => anomalies.add('NETWORK_SESSION_DISCONNECTED');
  if (disconnectedEvent) cdp.on(disconnectedEvent, disconnected);
  sample('subscribed');

  return {
    markStart(timestamp) {
      firstMarker = timestamp;
      sample('window-start', undefined, timestamp);
      startMarkerOrder = eventCount;
    },
    markEnd(timestamp) {
      lastMarker = timestamp;
      sample('window-end', undefined, timestamp);
      endMarkerOrder = eventCount;
    },
    stop() {
      for (const [name, listener] of listeners) cdp.off(name, listener);
      if (disconnectedEvent) cdp.off(disconnectedEvent, disconnected);
      sample('unsubscribed');
      const validWindow = validTime(firstMarker) && validTime(lastMarker) && lastMarker > firstMarker;
      const inWindow = timestamp => !validWindow || (timestamp >= firstMarker && timestamp < lastMarker);
      if (!validWindow) anomalies.add('NETWORK_CLOCK_UNKNOWN');
      if (unmatched.some(inWindow)) anomalies.add('NETWORK_MISSING_START_EVENT');
      if (droppedCount) anomalies.add('NETWORK_DROPPED_BY_CAP');
      const t0 = validWindow ? firstMarker : records.reduce((min, leg) => Math.min(min, leg.start), Infinity);
      const relativeMs = timestamp => (timestamp - t0) * 1000;
      const counts = { requestCount: 0, finishedCount: 0, failedCount: 0, cancelledCount: 0,
        redirectedCount: 0, preWindowCount: 0, outOfScopeCount, responseCount: 0, handshakeCount: 0 };
      let pendingCount = 0;
      const observations = records.flatMap((leg, index) => {
        if (!inWindow(leg.start)) {
          if (leg.start < firstMarker) counts.preWindowCount++;
          else counts.outOfScopeCount++;
          return [];
        }
        counts.requestCount++;
        const terminal = leg.end !== undefined && inWindow(leg.end);
        const headers = leg.responseAt !== undefined && inWindow(leg.responseAt);
        const state = terminal ? leg.state : validWindow ? 'in-flight-at-window-end' : 'clock-unknown';
        if (state === 'in-flight-at-window-end') pendingCount++;
        if (headers) counts.responseCount++;
        if (state === 'finished') {
          counts.finishedCount++;
          if (!headers) anomalies.add('NETWORK_MISSING_RESPONSE_EVENT');
        }
        if (state === 'redirected') counts.redirectedCount++;
        if (state === 'failed') counts.failedCount++;
        if (state === 'cancelled') counts.cancelledCount++;
        if (state === 'websocket-handshake') counts.handshakeCount++;
        const metrics = {};
        if (state === 'finished') metrics.duration = measured((leg.end - leg.start) * 1000, 'ms', networkDurationMethod);
        if (terminal && leg.bytes !== undefined) metrics.bytes = measured(leg.bytes, 'bytes', 'cdp-encodedDataLength');
        if (headers) metrics.status = measured(leg.statusCode, 'count', 'cdp-response-status');
        const row = {
          sourceId: 'network', context: { clockId, targetId }, startMs: relativeMs(leg.start),
          ...(terminal ? { endMs: relativeMs(leg.end) } : {}),
          metrics, sourceRefs: [{ artifactId: normalizedArtifactId(runId) }],
          data: { lifecycle: state, resourceType: leg.type, ...(leg.method && { method: leg.method }),
            ...(headers && { statusCode: leg.statusCode, responseAtMs: relativeMs(leg.responseAt) }),
            ...(leg.cache && { servedFromCache: true }), ...(leg.serviceWorker && { fromServiceWorker: true }),
            ...(state === 'failed' || state === 'cancelled' ? { loadingFailed: true } : {}) },
        };
        return [
          { ...row, kind: 'network', id: observationId(runId, 'network', index) },
          ...(headers && leg.statusCode >= 400 ?
            [{ ...row, kind: 'http-error', id: observationId(runId, 'network', index + ':http') }] : []),
        ];
      });
      const reasons = [...anomalies];
      if (pendingCount) reasons.push('NETWORK_IN_FLIGHT_AT_WINDOW_END');
      return {
        observations,
        coverage: {
          sourceId: 'network', adapterVersion: networkAdapterVersion, scope: { targetId },
          status: reasons.length ? 'partial' : 'complete', observedCount: observations.length,
          droppedCount, pendingCount, reasons,
          limits: { maxEntries, scopePolicy: 'page-session-only; Worker and OOPIF sessions unsupported', ...counts,
            eventCount, lifecycleSampleCount: trace.length, lifecycleSampleHash: semanticHash(trace),
            sessionFingerprint: semanticHash([runId, sessionId]).slice(0, 12),
            ...(startMarkerOrder !== undefined ? { startMarkerOrder } : {}),
            ...(endMarkerOrder !== undefined ? { endMarkerOrder } : {}),
            ...(validWindow ? { windowDefinition: networkWindow } : {}),
            ...Object.fromEntries(Array.from({ length: Math.ceil(trace.length / 4) }, (_, index) =>
              ['lifecycleSample' + index, JSON.stringify(trace.slice(index * 4, index * 4 + 4))])),
          },
          ...(validWindow ? { interval: { clockId, startMs: 0, endMs: relativeMs(lastMarker) } } : {}),
        },
        clock: { clockId, nativeUnit: 's', status: validWindow ? 'verified' : 'unverified',
          method: validWindow ? 'cdp-renderer-timeticks' : 'cdp-network-monotonic-first-request',
          ...(Number.isFinite(t0) ? { captureStartNative: t0 } : {}) },
      };
    },
  };
}
