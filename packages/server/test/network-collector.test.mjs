import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { analyze, queryEvidence } from '../src/analysis/index.mjs';
import { assessMetric } from '../src/analysis/eligibility.mjs';
import { normalizeEvidence } from '../src/evidence/index.mjs';
import { ArtifactStore } from '../src/storage/store.mjs';
import { createNetworkCollector } from '../src/network-collector.mjs';

const disconnected = Symbol('disconnected');
const canary = 'private-network-canary';
const session = () => Object.assign(new EventEmitter(), { id: () => 'fixture-session' });

function fixture(cdp = session(), limit = 50, runId = 'network-fixture') {
  const collector = createNetworkCollector(cdp, runId, 'cdp-target', limit, disconnected);
  function emit(name, requestId, timestamp, fields) {
    cdp.emit('Network.' + name, { requestId: requestId + canary, timestamp, ...fields });
  }
  function start(id, at, fields) {
    emit('requestWillBeSent', id, at, {
      type: 'Fetch', request: { url: 'http://' + canary + '@localhost/' + canary + '?secret=' + canary,
        method: 'GET', headers: { Authorization: canary, Cookie: canary }, postData: canary }, ...fields,
    });
  }
  const headers = (id, at, status, fields) => emit('responseReceived', id, at, { response: { status, ...fields } });
  const finish = (id, at) => emit('loadingFinished', id, at, { encodedDataLength: 42 });
  function stop() {
    const { observations, coverage, clock } = collector.stop();
    const evidence = normalizeEvidence({ runId, observations, coverage: [coverage], clocks: [clock] });
    const manifest = { runId, status: 'partial', durationMs: 200, artifacts: [{ kind: 'evidence', id: evidence.artifactId }] };
    return { coverage, evidence, manifest, functional: 'pass' };
  }
  return { cdp, collector, emit, start, headers, finish, stop };
}

test('network legs retain in-window headers, scoped counts and safe lifecycle data', () => {
  const { collector, emit, start, headers, finish, stop } = fixture();
  start('early', 9.9);
  collector.markStart(10);
  headers('early', 10.01, 500);
  finish('early', 10.02);
  start('redirect', 10.05);
  start('redirect', 10.1, { redirectResponse: { status: 302 } });
  headers('redirect', 10.12, 200, { fromDiskCache: true, fromServiceWorker: true });
  finish('redirect', 10.15);
  start('control', 10.2);
  headers('control', 10.25, 202, { mimeType: 'text/event-stream' });
  start('late-terminal', 10.27);
  headers('late-terminal', 10.28, 404);
  start('server-error', 10.3);
  headers('server-error', 10.31, 500);
  finish('server-error', 10.32);
  start('aborted', 10.4);
  emit('loadingFailed', 'aborted', 10.5, { canceled: true, errorText: canary });
  start('transport', 10.5);
  emit('loadingFailed', 'transport', 10.6, { errorText: canary });
  emit('webSocketWillSendHandshakeRequest', 'socket', 10.6);
  emit('webSocketHandshakeResponseReceived', 'socket', 10.7, { response: { status: 101, headers: { Cookie: canary } } });
  collector.markEnd(11);
  finish('late-terminal', 11.1);
  start('out', 11.2);
  const { coverage, evidence, manifest } = stop();
  assert.equal(coverage.droppedCount, 0);
  assert.equal(coverage.pendingCount, 2);
  assert.deepEqual(coverage.reasons, ['NETWORK_IN_FLIGHT_AT_WINDOW_END']);
  assert.deepEqual(Object.fromEntries(['request', 'finished', 'preWindow', 'outOfScope', 'redirected',
    'failed', 'cancelled', 'response', 'handshake'].map(key => [key, coverage.limits[key + 'Count']])),
  { request: 8, finished: 2, preWindow: 1, outOfScope: 1, redirected: 1, failed: 1, cancelled: 1, response: 6, handshake: 1 });
  const rows = evidence.observations.filter(item => item.kind === 'network');
  const control = rows.find(row => row.data.statusCode === 202);
  assert.equal(control.data.lifecycle, 'in-flight-at-window-end');
  assert.equal(control.data.resourceType, 'EventSource');
  assert.equal(control.metrics.duration, undefined);
  assert.equal(rows.find(row => row.data.statusCode === 404).endMs, undefined);
  assert.equal(rows.find(row => row.data.statusCode === 200).data.servedFromCache, true);
  assert.equal(rows.find(row => row.data.statusCode === 200).metrics.bytes.value, 42);
  assert.equal(rows.find(row => row.data.statusCode === 101).data.lifecycle, 'websocket-handshake');
  assert.ok(!rows.some(row => row.data.statusCode === 418));
  const page = queryEvidence(evidence, 'network.slowest', {}, { limit: 1 });
  assert.equal(page.rows.length, 1);
  assert.equal(page.coverage[0].observedCount, 10);
  assert.equal(page.coverage[0].pendingCount, 2);
  const controls = queryEvidence(evidence, 'network.slowest').rows;
  assert.equal(controls.find(row => row.data.statusCode === 202).data.lifecycle, 'in-flight-at-window-end');
  assert.doesNotMatch(JSON.stringify({ evidence, page, controls }), new RegExp(canary));
  assert.match(coverage.limits.lifecycleSampleHash, /^[a-f0-9]{64}$/);
  const report = analyze(manifest, evidence);
  assert.equal(report.metrics['network.duration.max'].status, 'unavailable');
  assert.equal(report.metrics['network.duration.completed.max'].status, 'measured');
  assert.equal(report.metrics['network.cancelled.observed.count'].value, 1);
});

test('open headers can support an HTTP count while duration is ineligible and clocks/sources stay independent', () => {
  for (const knownStatus of [true, false]) {
    const { collector, start, headers, stop } = fixture();
    collector.markStart(10);
    start('held', 10.1);
    if (knownStatus) headers('held', 10.2, 202);
    collector.markEnd(11);
    const entry = stop();
    assert.equal(assessMetric(entry, 'network.duration.max').eligibility, 'partial-estimate');
    const status = assessMetric(entry, 'network.httpError.count');
    assert.equal(status.eligibility, knownStatus ? 'eligible' : 'partial-estimate');
    assert.equal(status.value, knownStatus ? 0 : undefined);
    const report = analyze(entry.manifest, entry.evidence);
    assert.equal(report.metrics['scenario.duration.median'].value, 200);
    assert.equal(report.metrics['network.httpError.count'].value, knownStatus ? 0 : undefined);
  }
});

test('a finished request uses the native terminal time when Chrome observes headers slightly later', () => {
  for (const [terminal, expected] of [[10.1996, 'eligible'], [10.09, 'partial-estimate']]) {
    const { collector, start, headers, finish, stop } = fixture();
    collector.markStart(10);
    start('request', 10.1);
    headers('request', 10.2, 200);
    finish('request', terminal);
    collector.markEnd(11);
    const entry = stop();
    const metric = assessMetric(entry, 'network.duration.max');
    assert.equal(metric.eligibility, expected);
    if (expected === 'eligible') {
      assert.equal(entry.coverage.status, 'complete');
      assert.equal(metric.value, (terminal - 10.1) * 1000);
      assert.equal(assessMetric(entry, 'network.httpError.count').value, 0);
    } else {
      assert.ok(entry.coverage.reasons.includes('NETWORK_MALFORMED_LIFECYCLE'));
    }
  }
});

test('malformed, wrong-owner, missing-clock and cap evidence cannot certify coverage', () => {
  const { collector, emit, start, headers, finish, stop } = fixture(session(), 2);
  collector.markStart(10);
  start('first', 10.1);
  start('second', 10.2);
  start('overflow', 10.3);
  emit('loadingFinished', 'first', 10.4, { sessionId: 'other-session' });
  emit('responseReceived', 'first', 10.5, { targetId: 'other-target', response: { status: 418 } });
  emit('loadingFinished', 'missing', 10.55);
  headers('second', 10.6, 0);
  finish('second', 10.7);
  start('no-clock', undefined);
  collector.markEnd(11);
  const entry = stop();
  assert.equal(entry.coverage.status, 'partial');
  assert.equal(entry.coverage.droppedCount, 1);
  assert.equal(entry.coverage.pendingCount, 1);
  assert.deepEqual(new Set(entry.coverage.reasons), new Set([
    'NETWORK_CLOCK_UNKNOWN', 'NETWORK_MISSING_START_EVENT', 'NETWORK_MISSING_RESPONSE_EVENT',
    'NETWORK_DROPPED_BY_CAP', 'NETWORK_MALFORMED_LIFECYCLE', 'NETWORK_OWNERSHIP_UNVERIFIED',
    'NETWORK_IN_FLIGHT_AT_WINDOW_END',
  ]));
  assert.equal(assessMetric(entry, 'network.httpError.count').value, undefined);
  assert.ok(!entry.evidence.observations.some(row => row.data.statusCode === 418));
});

test('capture stopped without an end marker removes every listener and a subsequent capture works', () => {
  const cdp = session();
  const aborted = fixture(cdp);
  aborted.collector.markStart(10);
  aborted.start('open', 10.1);
  cdp.emit(disconnected);
  const entry = aborted.stop();
  assert.deepEqual(cdp.eventNames(), []);
  assert.equal(entry.coverage.interval, undefined);
  assert.ok(entry.coverage.reasons.includes('NETWORK_SESSION_DISCONNECTED'));
  assert.ok(entry.coverage.reasons.includes('NETWORK_CLOCK_UNKNOWN'));
  const next = fixture(cdp);
  next.collector.markStart(20);
  next.start('complete', 20.1);
  next.headers('complete', 20.2, 200);
  next.finish('complete', 20.3);
  next.collector.markEnd(21);
  const recovered = next.stop();
  assert.deepEqual(cdp.eventNames(), []);
  assert.equal(recovered.coverage.status, 'complete');
  assert.equal(recovered.coverage.pendingCount, 0);
  assert.equal(assessMetric(recovered, 'network.duration.max').eligibility, 'eligible');
});

test('default export preserves coverage and status with no request payload canaries', async context => {
  const directory = await mkdtemp(join(await realpath(tmpdir()), 'network-collector-test-'));
  const store = await ArtifactStore.open(directory);
  context.after(async () => {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  });
  const { runId } = await store.beginRun({ captureMode: 'baseline' });
  const { collector, start, headers, stop } = fixture(session(), 50, runId);
  collector.markStart(10);
  start('open', 10.1);
  headers('open', 10.2, 202, { headers: { 'set-cookie': canary } });
  collector.markEnd(11);
  const { evidence } = stop();
  await store.finalizeRun(runId, { status: 'partial', evidence });
  const bundle = await store.exportRuns([runId]);
  const exported = await readFile(join(directory, 'exports', bundle.artifactId, runId + '.json'), 'utf8');
  assert.doesNotMatch(exported, new RegExp(canary));
  const result = JSON.parse(exported);
  assert.equal(result.evidence.coverage[0].pendingCount, 1);
  assert.equal(result.evidence.observations[0].data.statusCode, 202);
});
