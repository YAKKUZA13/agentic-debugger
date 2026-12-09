import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtemp, mkdir, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { gunzipSync, gzipSync } from 'node:zlib';
import { CDPSessionEvent } from 'puppeteer-core';
import { createTraceCoordinator, tracePartialName, traceProfiles } from '../src/trace-capture.mjs';
import { compare } from '../src/analysis/comparison.mjs';
import { ArtifactStore, publicManifest } from '../src/storage/store.mjs';
import { analyzeTrace } from '../src/perfetto.mjs';

const trace = JSON.stringify({ traceEvents: [{ cat: 'blink.user_timing', name: 'mark', ts: 1 }] });
const stalled = () => new Promise(() => {});

class Session extends EventEmitter {
  calls = [];
  categories = ['blink.user_timing'];
  chunks = [];
  dataLossOccurred = false;
  closeStall = false;
  finalizeStall = false;
  disconnect = false;

  async send(method, params) {
    this.calls.push({ method, params });
    if (method === 'Tracing.getCategories') return { categories: this.categories };
    if (method === 'Tracing.getTrackEventDescriptor') return { descriptor: this.descriptor };
    if (method === 'Tracing.start') return {};
    if (method === 'Tracing.end') {
      if (this.finalizeStall) return {};
      if (this.disconnect) {
        this.emit(CDPSessionEvent.Disconnected);
        return stalled();
      }
      this.emit('Tracing.tracingComplete', { stream: 'trace-handle', dataLossOccurred: this.dataLossOccurred });
      return {};
    }
    if (method === 'IO.read') {
      const next = this.chunks.shift();
      if (next instanceof Error) throw next;
      return next ?? { data: '', eof: true };
    }
    if (method === 'IO.close') return this.closeStall ? stalled() : {};
    throw new Error(`Unexpected CDP method ${method}`);
  }
}

async function fixture(t, limits, diskStats) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'ad08-stream-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, 'runs', 'run-local');
  await mkdir(directory, { recursive: true });
  const session = new Session();
  const coordinator = createTraceCoordinator({ session: async () => session, root, limits: {
    bufferStopFraction: 0.9, finalizeMs: 35, cleanupMs: 15, minSpoolBytes: 16,
    reserveDiskBytes: 0, ...limits,
  }, diskStats });
  return { root, session, coordinator, directory, path: join(directory, 'trace.json.gz') };
}

test('direct stream writes checked gzip, hashes it and releases the global trace lease', async t => {
  const { coordinator, session, path, directory } = await fixture(t);
  session.chunks = [{ data: trace.slice(0, 12), eof: false }, {
    data: Buffer.from(trace.slice(12)).toString('base64'), base64Encoded: true, eof: true,
  }];
  const capture = coordinator.direct(path, 1024 * 1024);
  assert.throws(() => coordinator.claim(), { code: 'BUSY' });
  await capture.start();
  const result = await capture.finish();
  assert.equal(result.status, 'complete');
  assert.equal(result.eventCount, 1);
  assert.equal(result.streamBytes, Buffer.byteLength(trace));
  const compressed = await readFile(path);
  assert.equal(gunzipSync(compressed).toString(), trace);
  assert.equal(result.artifact.sha256, createHash('sha256').update(compressed).digest('hex'));
  assert.equal(session.calls.find(call => call.method === 'Tracing.start').params.transferMode, 'ReturnAsStream');
  assert.equal(session.calls.at(-1).method, 'IO.close');
  assert.equal(session.listenerCount('Tracing.bufferUsage'), 0);
  assert.deepEqual(await readdir(directory), ['trace.json.gz']);
  coordinator.claim()();
});

for (const mode of ['overflow', 'truncated-json', 'event-limit', 'byte-limit', 'stream-interruption']) {
  test(`direct stream quarantines ${mode} and permits the next capture`, async t => {
    const limits = mode === 'event-limit' ? { maxEvents: 1 } : mode === 'byte-limit' ? { totalInputBytes: 20 } : {};
    const { coordinator, session, path, directory } = await fixture(t, limits);
    const capture = coordinator.direct(path, 1024 * 1024);
    await capture.start();
    const data = mode === 'truncated-json' ? trace.slice(0, -1) : mode === 'event-limit' ?
      '{"traceEvents":[{},{}]}' : trace;
    session.chunks = mode === 'stream-interruption' ? [
      { data: '{"traceEvents":[', eof: false }, new Error('test stream interrupted'),
    ] : [{ data, eof: true }];
    if (mode === 'overflow') {
      session.emit('Tracing.bufferUsage', { percentFull: 0.99 });
      session.dataLossOccurred = true;
      assert.equal(capture.stopSignal.reason.code, 'LIMIT_EXCEEDED');
    }
    const result = await capture.finish();
    assert.equal(result.status, 'partial');
    assert.equal(result.errorCode, mode === 'truncated-json' ? 'UNSAFE_ARTIFACT' : mode === 'stream-interruption' ? 'CAPTURE_FAILED' : 'LIMIT_EXCEEDED');
    assert.deepEqual(await readdir(directory), result.quarantine ? [tracePartialName] : []);
    assert.equal(session.calls.at(-1).method, 'IO.close');
    const next = coordinator.direct(path, 1024 * 1024);
    session.dataLossOccurred = false;
    session.chunks = [{ data: mode === 'byte-limit' ? '{"traceEvents":[{}]}' : trace, eof: true }];
    await next.start();
    assert.equal((await next.finish()).status, 'complete');
  });
}

for (const mode of ['finalize-stall', 'disconnect', 'close-stall']) {
  test(`direct stream bounds ${mode} and forbids reuse of uncertain browser`, async t => {
    const { coordinator, session, path } = await fixture(t);
    const capture = coordinator.direct(path, 1024 * 1024);
    session.finalizeStall = mode === 'finalize-stall';
    session.disconnect = mode === 'disconnect';
    session.closeStall = mode === 'close-stall';
    session.chunks = [{ data: trace, eof: true }];
    await capture.start();
    const result = await capture.finish();
    assert.equal(result.status, 'partial');
    assert.equal(result.errorCode, session.disconnect ? 'BROWSER_DISCONNECTED' : 'TIMEOUT');
    assert.equal(result.requiresBrowserClose, true);
    assert.throws(() => coordinator.claim(), { code: 'BROWSER_DISCONNECTED' });
  });
}

for (const mode of ['file-system', 'store-quota']) {
  test(`preflight enforces ${mode} capacity and releases the lease`, async t => {
    const bytes = 1024 * 1024;
    const { coordinator, session, path } = await fixture(t, {}, async () => ({
      bsize: 1n, bavail: BigInt(mode === 'file-system' ? 10 : bytes),
    }));
    const capture = coordinator.direct(path, mode === 'store-quota' ? 10 : bytes);
    await assert.rejects(capture.start(), { code: 'LIMIT_EXCEEDED' });
    const result = await capture.finish();
    assert.equal(result.failedPhase, 'prepare');
    assert.equal(result.errorCode, 'LIMIT_EXCEEDED');
    assert.deepEqual(session.calls, []);
    coordinator.claim()();
  });
}

test('Perfetto import attributes invalid gzip and missing binary to different phases', async t => {
  const { path, directory } = await fixture(t);
  const config = { offline: true, perfettoPath: join(directory, 'missing-executable') };
  const malformed = { phaseMs: {} };
  await writeFile(path, 'not a gzip');
  await assert.rejects(analyzeTrace(config, { tracePath: path, runId: 'run-fixture', diagnostics: malformed }), { code: 'UNSAFE_ARTIFACT' });
  assert.equal(malformed.failedPhase, 'validateGzip');
  const missing = { phaseMs: {} };
  await writeFile(path, gzipSync(trace));
  await assert.rejects(analyzeTrace(config, { tracePath: path, runId: 'run-fixture', diagnostics: missing }), { code: 'DEPENDENCY_MISSING' });
  assert.equal(missing.failedPhase, 'resolveBinary');
});

test('caller cancellation still finalizes and closes a dispatched browser trace', async t => {
  const { coordinator, session, path } = await fixture(t);
  const controller = new AbortController();
  const capture = coordinator.direct(path, 1024 * 1024);
  await capture.start(controller.signal);
  controller.abort();
  session.chunks = [{ data: trace, eof: true }];
  assert.equal((await capture.finish()).status, 'complete');
  assert.equal(session.calls.at(-1).method, 'IO.close');
  coordinator.claim()();
});

test('direct stream comparison checks mode and profile version independently of per-run telemetry', () => {
  const environment = {
    browserVersion: '1', backendVersion: '1', backendSchemaHash: 'abc', os: 'test', arch: 'x64',
    hardware: 'machine', headless: true, viewport: { width: 800, height: 600 }, reset: 'warm',
    captureMode: 'cdp-full', traceProfileVersion: 'cdp-chrome-json-v1',
  };
  const entry = (runId, ms) => ({ manifest: { runId, status: 'completed', scenarioHash: 'same-scenario',
    environment: { ...environment }, steps: [], assertions: [{ id: 'check', status: 'pass' }],
    traceCapture: { phaseMs: { finalize: ms } } } });
  const baseline = entry('run-first', 10);
  const current = entry('run-current', 40);
  assert.equal(compare([baseline], [current]).comparability.status, 'comparable');
  current.manifest.environment.captureMode = 'extended';
  const mixed = compare([baseline], [current]).comparability;
  assert.equal(mixed.status, 'inconclusive');
  assert(mixed.reasons.some(reason => reason.includes('captureMode')));
  current.manifest.environment.captureMode = 'cdp-full';
  current.manifest.environment.traceProfileVersion = 'future-profile';
  assert.equal(compare([baseline], [current]).comparability.status, 'inconclusive');
});

test('public trace diagnostics exclude raw and untrusted fields', () => {
  const manifest = publicManifest({ captureMode: 'cdp-full', assertions: [], steps: [], artifacts: [], traceCapture: {
    status: 'partial', failedPhase: '/private/path', token: 'confidential', phaseMs: { finalize: 4, extra: 'payload' },
    quarantine: { sha256: 'private-digest' }, streamBytes: 123,
  } });
  assert.deepEqual(JSON.parse(JSON.stringify(manifest.traceCapture)), { status: 'partial', phaseMs: { finalize: 4 }, streamBytes: 123 });
});

test('adaptive policy ends a short window once and does not cancel its caller', async t => {
  const { coordinator, session, path } = await fixture(t, { maxDurationMs: 20 });
  const caller = new AbortController();
  const stopped = new Promise(resolve => session.once('Tracing.tracingComplete', resolve));
  const capture = coordinator.direct(path, 1024 * 1024, undefined, 'trace-interaction-v1');
  session.categories = traceProfiles['trace-interaction-v1'].categories;
  session.chunks = [{ data: trace, eof: true }];
  await capture.start(caller.signal);
  await Promise.race([stopped, delay(1000).then(() => assert.fail('duration stop did not fire'))]);
  const finishing = capture.finish();
  assert.equal(capture.finish(), finishing);
  const result = await finishing;
  assert.equal(result.status, 'complete');
  assert.equal(result.windowEnd, 'duration-limit');
  assert.equal(caller.signal.aborted, false);
  assert.equal(session.calls.filter(call => call.method === 'Tracing.end').length, 1);
  assert.deepEqual(session.calls.find(call => call.method === 'Tracing.start').params.traceConfig.includedCategories,
    traceProfiles['trace-interaction-v1'].categories);
});

test('unsupported categories stop before dispatch and permit a separately selected profile', async t => {
  const { coordinator, session, path } = await fixture(t);
  const capture = coordinator.direct(path, 1024 * 1024, undefined, 'trace-layout-v1');
  await assert.rejects(capture.start(), { traceReason: 'unsupported-category' });
  assert.equal((await capture.finish()).reason, 'unsupported-category');
  assert.deepEqual(session.calls.map(call => call.method), ['Tracing.getCategories']);
  const next = coordinator.direct(path, 1024 * 1024);
  session.chunks = [{ data: trace, eof: true }];
  await next.start();
  session.emit('Tracing.tracingComplete', { stream: 'stale-handle' });
  assert.equal((await next.finish()).status, 'complete');
  assert.equal(session.calls.some(call => call.params?.handle === 'stale-handle'), false);
});

test('Perfetto descriptor recovers empty legacy category discovery', async t => {
  const { coordinator, session, path } = await fixture(t);
  const required = traceProfiles['trace-layout-v1'].categories;
  const field = (tag, data) => Buffer.concat([Buffer.from([tag, data.length]), data]);
  session.categories = [];
  session.descriptor = Buffer.concat(required.map(name => field(10, field(10, Buffer.from(name))))).toString('base64');
  session.chunks = [{ data: trace, eof: true }];
  const capture = coordinator.direct(path, 1024 * 1024, undefined, 'trace-layout-v1');
  await capture.start();
  const result = await capture.finish();
  assert.equal(result.status, 'complete');
  assert.deepEqual(result.categoryDiscovery, { method: 'getTrackEventDescriptor', count: 2, configuredSeen: required, missing: [] });
  assert.deepEqual(session.calls.slice(0, 3).map(call => call.method),
    ['Tracing.getCategories', 'Tracing.getTrackEventDescriptor', 'Tracing.start']);
});

test('an invalid or descriptive-only category descriptor cannot authorize tracing', async t => {
  const { coordinator, session, path } = await fixture(t);
  session.categories = [];
  const descriptions = Buffer.from('blink.user_timing');
  for (const payload of [Buffer.from([10, 4, 10, 9]).toString('base64'),
    Buffer.concat([Buffer.from([10, 2 + descriptions.length, 18, descriptions.length]), descriptions]).toString('base64')]) {
    session.descriptor = payload;
    const capture = coordinator.direct(path, 1024 * 1024, undefined, 'trace-layout-v1');
    await assert.rejects(capture.start(), { traceReason: 'category-probe-unavailable' });
    assert.equal((await capture.finish()).reason, 'category-probe-unavailable');
  }
  assert.equal(session.calls.some(call => call.method === 'Tracing.start'), false);
});

test('historical-cap oversize stream preserves the lightweight run and requires a separate capture', async t => {
  const { root, coordinator, session } = await fixture(t);
  const store = await ArtifactStore.open(root);
  try {
    const { DiagnosticService } = await import('../dist/service.mjs');
    const audit = { begin() {}, finish() {}, within(_span, capture) { return capture(); },
      measureUpstream(_backend, _name, _args, task) { return task(); } };
    const service = new DiagnosticService({ offline: true, allowOrigins: [], perfettoPath: join(root, 'missing') }, store, {}, audit);
    const url = 'http://127.0.0.1:4173/';
    const entry = { scenarioId: 'scenario-fixture', scenarioHash: 'trace-scenario-fixture',
      scenario: { startUrl: url, steps: [] } };
    session.categories = traceProfiles['trace-interaction-v1'].categories;
    let captures = 0;
    const host = { id: 'session-fixture', connection: {
      url: () => url, metadata: {},
      async capture(_scenario, { tracePath, traceQuotaBytes, mode, signal }) {
        captures++;
        let result;
        if (mode !== 'baseline') {
          const current = coordinator.direct(tracePath, traceQuotaBytes, undefined, mode);
          await current.start(signal);
          result = await current.finish();
        }
        return { status: result?.status === 'partial' ? 'partial' : 'completed', trace: result?.status === 'complete', traceCapture: result,
          steps: [{ id: 'work', status: 'pass' }], assertions: [{ id: 'ok', status: 'pass' }],
          clocks: [{ clockId: 'runtime', nativeUnit: 'ms', status: 'unverified', method: 'fixture' }],
          coverage: [{ sourceId: 'runtime', adapterVersion: '1', status: 'complete',
            scope: { targetId: 'target-fixture' }, observedCount: 1, reasons: [] }],
          observations: [{ id: 'fixture-runtime', sourceId: 'runtime', kind: 'console-error', startMs: 0,
            context: { clockId: 'runtime', targetId: 'target-fixture' }, sourceRefs: [],
            metrics: { pageErrors: { status: 'measured', value: 0, unit: 'count', method: 'fixture' } } }],
        };
      },
    } };
    const readSize = 256 * 1024;
    const chunk = { data: ' '.repeat(readSize), eof: false };
    session.chunks = Array(385).fill(chunk);
    const record = mode => service.record(host, entry, mode, undefined, new AbortController().signal, () => {});
    const partial = await record('cdp-full');
    assert.equal(captures, 1);
    assert.equal(partial.status, 'partial');
    assert.equal(partial.traceCapture.reason, 'stream-limit');
    assert.equal(partial.traceCapture.streamBytes, 96 * 1024 * 1024 + readSize);
    assert.ok(partial.traceCapture.quarantine.bytes <= partial.traceCapture.spoolLimitBytes);
    assert.equal(partial.assertions[0].status, 'pass');
    assert.equal((await store.getEvidence(partial.runId)).observations[0]?.metrics.pageErrors.value, 0, partial.limitations.join(', '));
    assert.equal(session.calls.filter(call => call.method === 'Tracing.start').length, 1);

    session.chunks = [{ data: trace, eof: true }];
    const smaller = await record('trace-interaction-v1');
    assert.equal(captures, 2);
    assert.equal(smaller.traceCapture.status, 'complete');
    assert.equal(smaller.status, 'partial');
    assert.equal(smaller.traceImport.errorCode, 'DEPENDENCY_MISSING');
    assert.equal(smaller.artifacts.find(artifact => artifact.kind === 'trace').sha256, smaller.traceCapture.artifact.sha256);

    const baseline = await record('baseline');
    assert.equal(baseline.status, 'completed');
    assert.equal(baseline.traceImport, undefined);
    assert.equal(session.calls.filter(call => call.method === 'Tracing.start').length, 2);
  } finally {
    await store.close();
  }
});

test('invalid stream encoding and capacity error have distinct outcomes', async t => {
  const { coordinator, session, path } = await fixture(t);
  for (const [chunk, reason] of [
    [{ data: '!!!!', base64Encoded: true, eof: true }, 'invalid-stream'],
    [Object.assign(new Error('simulated capacity failure'), { code: 'ENOSPC' }), 'disk-quota'],
  ]) {
    const capture = coordinator.direct(path, 1024 * 1024);
    await capture.start();
    session.chunks = [chunk];
    const result = await capture.finish();
    assert.equal(result.status, 'partial');
    assert.equal(result.reason, reason);
    assert.equal(session.calls.at(-1).method, 'IO.close');
  }
});

test('Perfetto import timeout terminates its owned child and allows a separate import', { skip: process.platform === 'win32' }, async t => {
  const { directory, path } = await fixture(t);
  const executable = join(directory, 'owned-import-fixture');
  const pidPath = join(directory, 'fixture.pid');
  const header = 'kind,id,ts,dur,name,pid,tid,track,start_count,end_count,self_count,inclusive_count';
  const csv = header + '\nmeta,0,0,0,,0,0,0,1,1,0,0\n';
  const script = body => writeFile(executable, `#!${process.execPath}
if (process.argv[2] === '--version') console.log('Perfetto v59.1');
else { ${body} }
`, { mode: 0o700 });
  await writeFile(path, gzipSync(trace));
  await script(`require('node:fs').writeFileSync(${JSON.stringify(pidPath)}, String(process.pid));
    setInterval(() => {}, 1000);`);
  const config = { offline: true, perfettoPath: executable };
  const diagnostics = { phaseMs: {} };
  const args = { tracePath: path, runId: 'run-fixture' };
  await assert.rejects(analyzeTrace(config, { ...args, diagnostics, nativeQueryMs: 500 }), { code: 'TIMEOUT' });
  assert.equal(diagnostics.failedPhase, 'nativeImportAndQuery');
  const pid = Number(await readFile(pidPath, 'utf8'));
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  if (process.platform === 'linux') {
    assert.equal(diagnostics.childRssMethod, 'linux-proc-vmrss-100ms');
    assert.ok(diagnostics.peakChildRssBytes > 0);
  }
  await script(`process.stdout.write(${JSON.stringify(csv)});`);
  const recovered = await analyzeTrace(config, { ...args, traceProfile: 'trace-layout-v1' });
  assert.equal(recovered.importSummary.sliceCount, 1);
  assert.equal(recovered.coverage.find(item => item.sourceId === 'perfetto-layout').status, 'unavailable');
  assert.equal(recovered.coverage.find(item => item.sourceId === 'perfetto-cpu').status, 'not-applicable');
  const prefix = 'agentic-debugger-11111111-2222-4333-8444-555555555555';
  const marker = { name: prefix + '-start', endName: prefix + '-end', clockId: 'document-clock',
    documentId: 'document-fixture', targetId: 'target-fixture', captureStartNative: 0, captureEndNative: 1000 };
  const layouts = Array.from({ length: 401 }, (_, id) => `layout,${id + 3},2000000,1000000,Layout,8,9,10,0,0,0,0`);
  const truncatedCsv = [csv.trimEnd(), `marker,1,1000000,0,${marker.name},8,9,10,0,0,0,0`,
    `marker,2,1001000000,0,${marker.endName},8,9,10,0,0,0,0`, ...layouts].join('\n') + '\n';
  await script(`process.stdout.write(${JSON.stringify(truncatedCsv)});`);
  const truncated = await analyzeTrace(config, { ...args, traceProfile: 'trace-layout-v1', clockMarkers: [marker],
    clocks: [{ clockId: marker.clockId, captureStartNative: 0 }] });
  const coverage = truncated.coverage.find(item => item.sourceId === 'perfetto-layout');
  assert.equal(coverage.status, 'partial');
  assert.equal(coverage.observedCount, 400);
  assert.equal(coverage.droppedCount, undefined);
  await assert.rejects(analyzeTrace(config, { ...args, expectedArtifact: {
    bytes: (await readFile(path)).length, sha256: '0'.repeat(64),
  } }), { code: 'UNSAFE_ARTIFACT' });
});

test('adaptive cancellation saves the checked short stream and releases its session lease', async t => {
  const { coordinator, session, path } = await fixture(t);
  const controller = new AbortController();
  const mode = 'trace-layout-v1';
  session.categories = traceProfiles[mode].categories;
  session.chunks = [{ data: trace, eof: true }];
  const capture = coordinator.direct(path, 1024 * 1024, undefined, mode);
  await capture.start(controller.signal);
  controller.abort();
  const result = await capture.finish();
  assert.equal(result.windowEnd, 'cancelled');
  assert.equal(result.status, 'complete');
  assert.equal(session.calls.filter(call => call.method === 'IO.close').length, 1);
  assert.equal(session.listenerCount('Tracing.tracingComplete'), 0);
  coordinator.claim()();
});
