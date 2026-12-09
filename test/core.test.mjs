import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createDebugger, measurement, observeBrowser, registerWebMcp } from 'agentic-browser-debugger';

test('records spans, exposes detached reads, and preserves zero and missing measurements', () => {
  let time = 0;
  const recorder = createDebugger({ app: 'test', revision: 'r1', clock: { now: () => time, timeOrigin: 100 } });
  const operation = recorder.startOperation('load');
  const network = operation.startSpan('network');
  time = 14;
  network.end();
  const render = operation.startSpan('render');
  time = 19;
  render.end();
  operation.measure('retry', measurement(0, 'count'));
  operation.measure('size', measurement(undefined, 'bytes'));
  operation.finish();
  const snapshot = recorder.snapshot();
  const [record] = snapshot.operations;
  assert.equal(record.id, operation.id);
  assert.deepEqual(record.spans.map(span => span.durationMs), [14, 5]);
  assert.deepEqual(record.measurements.retry, { status: 'measured', value: 0, unit: 'count' });
  assert.deepEqual(record.measurements.size, { status: 'unavailable', unit: 'bytes' });
  assert.deepEqual(snapshot.clock, { unit: 'ms', timeOrigin: 100 });
  record.spans.pop();
  assert.equal(recorder.getOperation(operation.id).spans.length, 2);
  assert.deepEqual(recorder.snapshot(), JSON.parse(JSON.stringify(recorder.snapshot())));
});

test('abort closes active spans, ignores late writes, and permits a later retry', () => {
  let time = 0;
  const recorder = createDebugger({ app: 'test', maxOperations: 1, clock: { now: () => time } });
  const controller = new AbortController();
  const operation = recorder.startOperation('load', { signal: controller.signal });
  const fetch = operation.startSpan('fetch');
  assert.equal(recorder.startOperation('over capacity').id, null);
  time = 30;
  controller.abort();
  time = 60;
  fetch.end();
  operation.finish('failed');
  operation.measure('late', measurement(1, 'count'));
  assert.equal(recorder.getOperation(operation.id).state, 'cancelled');
  assert.equal(recorder.getOperation(operation.id).spans[0].durationMs, 30);
  assert.equal(recorder.getOperation(operation.id).measurements.late, undefined);
  assert.equal(recorder.snapshot().dropped.operations, 1);
  const retry = recorder.startOperation('retry');
  retry.startSpan('unfinished');
  retry.finish('failed');
  assert.equal(recorder.getOperation(retry.id).spans[0].state, 'interrupted');
  assert.equal(recorder.getOperation(operation.id), null);
});

test('caps history, signal and per-operation payloads', () => {
  const recorder = createDebugger({ app: 'test', maxSignals: 2 });
  const operation = recorder.startOperation('request');
  for (let index = 0; index < 36; index++) {
    operation.startSpan(`span-${index}`).end();
    operation.measure(`metric-${index}`, measurement(index, 'count'));
    recorder.recordSignal('watch', index);
  }
  const snapshot = recorder.snapshot();
  assert.deepEqual(snapshot.signals.map(signal => signal.at), [35, 34]);
  assert.equal(snapshot.operations[0].spans.length, 32);
  assert.equal(Object.keys(snapshot.operations[0].measurements).length, 32);
  assert.deepEqual(snapshot.dropped, { operations: 0, spans: 4, measurements: 4, signals: 34 });
});

test('the package can render server-side and use the explicit WebMCP fallback', async () => {
  const recorder = createDebugger({ app: 'server-render' });
  assert.equal((await registerWebMcp(recorder)).status, 'disabled');
  assert.equal((await registerWebMcp(recorder, { enabled: true })).status, 'unavailable');
  const browser = observeBrowser(recorder);
  assert.deepEqual(recorder.snapshot().sources, { 'browser.longtask': 'unavailable', 'browser.event': 'unavailable' });
  browser.dispose();
});
