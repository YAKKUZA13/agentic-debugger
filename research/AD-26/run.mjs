import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { connectBrowser } from '../../packages/server/src/browser.mjs';
import { normalizeEvidence } from '../../packages/server/src/evidence/index.mjs';
import { analyzeTrace } from '../../packages/server/src/perfetto.mjs';
import { scenarioSchema } from '../../packages/server/src/scenario.mjs';

const [chromePath, perfettoPath, output = 'artifacts/AD-26', ...selected] = process.argv.slice(2);
assert(chromePath && perfettoPath, 'Usage: node research/AD-26/run.mjs <trusted-chrome> <trusted-perfetto> [private-output-root]');
const supported = ['route', 'reload', 'managed-reload', 'cross-document', 'iframe', 'worker', 'bfcache', 'cancel', 'recovery'];
assert(selected.every(name => supported.includes(name)), 'Unknown fixture case');
const outputRoot = resolve(output);
await mkdir(outputRoot, { recursive: true });
const storeDir = await mkdtemp(join(outputRoot, 'run-'));
const config = { chromePath: resolve(chromePath), perfettoPath: resolve(perfettoPath), storeDir, offline: true };
const attempts = [];
const result = { attempts, omittedCoverage: ['Worker profiling', 'iframe attribution'] };
const fixture = await readFile(new URL('./fixture.html', import.meta.url));
result.fixtureSha256 = createHash('sha256').update(fixture).digest('hex');
const gates = new Map();
const site = createServer((request, response) => {
  const { pathname: path, searchParams } = new URL(request.url, 'http://127.0.0.1');
  if (path === '/' || path === '/second') {
    response.writeHead(200, { 'content-type': 'text/html' }).end(fixture);
  } else if (path === '/frame') {
    response.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><title>Subframe</title>');
  } else if (path === '/worker.js') {
    response.writeHead(200, { 'content-type': 'text/javascript' }).end(`postMessage('ready');`);
  } else if (/^\/gate\/[a-z-]+\/(?:before|transit|after)$/.test(path) && !gates.has(path)) {
    gates.set(path, { response, persisted: searchParams.get('persisted') === 'true' });
  } else response.writeHead(404).end();
});

async function save() {
  await writeFile(join(storeDir, 'result.json'), `${JSON.stringify(result, null, 2)}\n`);
}

async function readGate(name, phase) {
  const path = `/gate/${name}/${phase}`;
  const deadline = AbortSignal.timeout(8000);
  while (!gates.has(path)) await delay(50, undefined, { signal: deadline });
  return {
    persisted: gates.get(path).persisted,
    release() {
      gates.get(path)?.response.writeHead(200, { 'content-type': 'application/json' }).end('{}');
      gates.delete(path);
    },
  };
}

function closeGates() {
  for (const { response } of gates.values()) response.end('{}');
  gates.clear();
}

function createScenario(origin, name) {
  return scenarioSchema.parse({
    schemaVersion: 1,
    name,
    startUrl: `${origin}/?case=${name}`,
    steps: [
      { id: 'start', action: 'click', locator: { css: '#start' } },
      ...(name === 'managed-reload' ? [
        { id: 'await-reload', action: 'waitFor', condition: { kind: 'textVisible', text: 'Reload available' } },
        { id: 'reload', action: 'reload' },
      ] : []),
      { id: 'await-finish', action: 'waitFor', condition: { kind: 'textVisible', text: 'Finish available' }, timeoutMs: 12000 },
      { id: 'finish', action: 'click', locator: { css: '#finish' } },
    ],
    assertions: [{ id: 'function', kind: 'textVisible', text: 'Done' }, { id: 'error-free', kind: 'noPageErrors' }],
    measurement: { settleMs: 250 },
  });
}

function identity({ documentId, navigationEpoch }) {
  return { documentId, navigationEpoch };
}

async function sha256(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

async function exercise(connection, origin, name) {
  const row = { name, outcome: 'failed' };
  attempts.push(row);
  const runId = `run-${randomUUID()}`;
  const tracePath = join(storeDir, `${runId}.json.gz`);
  const controller = new AbortController();
  const recording = connection.capture(createScenario(origin, name), {
    mode: 'extended', runId, tracePath, signal: controller.signal,
  }).then(capture => ({ capture }), error => ({ error, capture: error.captured }));

  try {
    const before = await readGate(name, 'before');
    row.before = identity(await connection.page('summary'));
    if (name === 'cancel') controller.abort(Object.assign(new Error('Fixture cancellation'), { code: 'CANCELLED' }));
    before.release();
    if (name === 'bfcache') {
      const transit = await readGate(name, 'transit');
      row.transit = identity(await connection.page('summary'));
      transit.release();
    }
    if (name !== 'cancel') {
      const after = await readGate(name, 'after');
      row.after = identity(await connection.page('summary'));
      if (name === 'bfcache') row.restoredFromBfcache = after.persisted;
      after.release();
    }
    const { error, capture } = await recording;
    assert(capture, `No capture produced for ${name}`);
    row.capture = capture.status;
    row.errorCode = error?.code ?? null;
    row.assertions = capture.assertions.map(assertion => assertion.status);
    row.coverage = capture.coverage;
    row.limits = capture.limitations;
    if (capture.trace) row.traceSha256 = await sha256(tracePath);
    const evidence = normalizeEvidence({ runId, observations: capture.observations, coverage: capture.coverage, clocks: capture.clocks });
    row.observations = evidence.observations.filter(item => ['long-task', 'event-timing', 'browser-loaf'].includes(item.sourceId))
      .map(({ id, kind, sourceId, context, metrics, startMs, endMs }) => ({ id, kind, sourceId, context, metrics, startMs, endMs }));
    row.clockIds = evidence.clocks.filter(clock => clock.method === 'document-performance-now').map(clock => clock.clockId);
    row.markerPairs = capture.clockMarkers.length;

    const tasks = row.observations.filter(item => item.sourceId === 'long-task');
    const observedFor = (source, documentId) => row.observations.filter(item => item.sourceId === source && item.context.documentId === documentId);
    assert.equal(new Set(tasks.map(item => `${item.context.documentId}:${item.startMs}:${item.endMs}`)).size, tasks.length,
      'duplicate long-task observations');
    if (name === 'cancel') {
      assert.equal(row.errorCode, 'CANCELLED');
      assert.equal(row.capture, 'partial');
      assert(tasks.every(item => item.context.documentId === row.before.documentId));
      row.outcome = 'passed';
      return;
    }

    assert.equal(error, undefined);
    assert.deepEqual(row.assertions, ['pass', 'pass']);
    if (name === 'bfcache') {
      assert.notEqual(row.before.documentId, row.transit.documentId);
      assert(row.after.navigationEpoch > row.transit.navigationEpoch);
      if (row.restoredFromBfcache) {
        assert.equal(row.after.documentId, row.before.documentId);
        assert(row.limits.some(limit => limit.includes('BFCache activation')));
        assert.equal(row.capture, 'partial');
        row.outcome = 'passed';
      } else {
        assert.notEqual(row.after.documentId, row.before.documentId);
        row.outcome = 'bfcache-unavailable';
      }
      return;
    }
    const changedDocument = ['reload', 'managed-reload', 'cross-document'].includes(name);
    if (changedDocument) {
      assert.notEqual(row.before.documentId, row.after.documentId);
      assert.equal(row.clockIds.length, 2);
      assert.equal(row.markerPairs, 0, 'Evidence v1 Perfetto does not join different document scopes');
    } else {
      assert.equal(row.before.documentId, row.after.documentId);
      assert.equal(row.clockIds.length, 1);
      assert.equal(row.markerPairs, 1);
      const imported = await analyzeTrace(config, { tracePath, runId, clocks: capture.clocks, clockMarkers: capture.clockMarkers });
      row.perfettoCoverage = imported.coverage;
      assert(imported.clocks.some(clock => clock.clockId === row.before.documentId && clock.status === 'verified'));
    }

    if (name === 'route' || changedDocument) assert(row.after.navigationEpoch > row.before.navigationEpoch);
    else assert.equal(row.after.navigationEpoch, row.before.navigationEpoch);
    for (const { documentId } of [row.before, row.after]) {
      assert(observedFor('event-timing', documentId).length >= 1, 'trusted click event was missing');
      assert(observedFor('long-task', documentId).length >= (changedDocument ? 1 : 2), 'known long task was missing');
      const coverage = row.coverage.find(item => item.sourceId === 'long-task' && item.scope.documentId === documentId);
      const checkpointAccepted = changedDocument && documentId === row.before.documentId && coverage?.status === 'partial' &&
        coverage.reasons.some(reason => reason.includes('final document drain was unavailable'));
      assert(coverage?.status === 'complete' || checkpointAccepted, 'unexpected long-task coverage gap');
    }
    row.outcome = 'passed';
  } catch (error) {
    row.failure = { name: error.name, code: error.code ?? null, message: error.message };
    controller.abort();
  } finally {
    closeGates();
    await recording;
    await save();
  }
}

let connection;
try {
  await new Promise((done, fail) => { site.once('error', fail); site.listen(0, '127.0.0.1', done); });
  const origin = `http://127.0.0.1:${site.address().port}`;
  connection = await connectBrowser(config, `${origin}/`);
  result.backend = connection.metadata;
  for (const name of selected.length ? selected : supported) {
    await exercise(connection, origin, name);
  }
  if (attempts.some(attempt => attempt.outcome === 'failed')) process.exitCode = 1;
} finally {
  await connection?.close();
  if (site.listening) await new Promise(done => site.close(done));
  await save();
  console.log(join(storeDir, 'result.json'));
}
