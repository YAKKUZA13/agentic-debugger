import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { plan } from '../../../research/C34/run.mjs';
import { compare, verify } from '../src/analysis/comparison.mjs';
import { queryStaticHotPaths } from '../src/analysis/static-correlation.mjs';
import { assertRegisteredAttempt, decideRegistered, registerCriteria, validateRegisteredSeries } from '../src/analysis/criteria.mjs';
import { assertSessionBuild, buildTrust, identifyBuild, watchBuild } from '../src/evidence/build-identity.mjs';
import { hashBytes, measured, semanticHash } from '../src/evidence/index.mjs';
import { ArtifactStore, publicManifest } from '../src/storage/store.mjs';
import { baselineProfile } from '../src/trace-capture.mjs';

const origin = 'http://127.0.0.1:8080';
const descriptor = {
  revision: 'abc123',
  worktreeSha256: hashBytes('dirty fixture'),
  assetManifestSha256: semanticHash({ '/app.js': hashBytes('fixture bytes') }),
};
const before = identifyBuild(origin, descriptor);
const after = identifyBuild(origin, {
  ...descriptor, revision: 'def456', assetManifestSha256: semanticHash({ '/app.js': hashBytes('updated fixture bytes') }),
});
const mismatch = { code: 'BUILD_IDENTITY_MISMATCH' };

test('content-addressed identity binds manifest bytes, approved mapping, dirty tree and origin', () => {
  assert.equal(before.buildId, 'build-2d2ddddf228d13269a14b0e9c858be977a6a2abeb5a6da1113f2370a52646448');
  assert.equal(identifyBuild(origin, Object.fromEntries(Object.entries(descriptor).reverse())).buildId, before.buildId);
  for (const change of [
    { worktreeSha256: hashBytes('another dirty tree') },
    { assetManifestSha256: semanticHash({ '/app.js': hashBytes('another bundle') }) },
    { assetManifestSha256: semanticHash({ '/other.js': hashBytes('fixture bytes') }) },
  ]) assert.notEqual(identifyBuild(origin, { ...descriptor, ...change }).buildId, before.buildId);
  assert.throws(() => identifyBuild(origin, { revision: 'abc123' }));
});

function browserEvents(pin) {
  const page = new EventEmitter();
  const cdp = new EventEmitter();
  const frame = {};
  Object.assign(page, { mainFrame: () => frame, frames: () => [frame], url: () => pin.origin + '/' });
  const monitor = watchBuild(pin, page, cdp);
  function response(type, served = pin.buildId, { cached = false, serviceWorker = false } = {}) {
    const request = { resourceType: () => type, isNavigationRequest: () => type === 'document', frame: () => frame };
    page.emit('request', request);
    page.emit('response', {
      request: () => request, url: page.url, status: () => 200, fromCache: () => cached, fromServiceWorker: () => serviceWorker,
      headers: () => ({ 'x-agentic-build-id': served }),
    });
    page.emit('requestfinished', request);
  }
  return { monitor, response, cdp };
}

test('fresh cold contexts accept two revisions and refuse in-place changes, stale caches and HMR', () => {
  const scenario = { ...plan().scenario, startUrl: origin + '/', reset: { cache: 'cold' } };
  assert.doesNotThrow(() => assertSessionBuild({ buildPin: before }, scenario, descriptor.revision));
  assert.throws(() => assertSessionBuild({ buildPin: before }, scenario, after.descriptor.revision), mismatch);
  assert.throws(() => assertSessionBuild({ buildPin: before }, { ...scenario, reset: { cache: 'warm' } }, descriptor.revision), mismatch);

  for (const pin of [before, after]) {
    const { monitor, response } = browserEvents(pin);
    response('document');
    monitor.assertCurrent();
    monitor.reset();
    response('document');
    response('script');
    assert.equal(monitor.begin(), pin.buildId);
    assert.equal(monitor.end(), pin.buildId);
  }
  for (const options of [{ cached: true }, { serviceWorker: true }]) {
    const { monitor, response } = browserEvents(before);
    response('document', before.buildId, options);
    assert.throws(() => monitor.begin(), mismatch);
  }
  const { monitor, response } = browserEvents(before);
  response('document');
  monitor.begin();
  response('script', after.buildId);
  response('script', before.buildId);
  assert.throws(() => monitor.end(), mismatch);
  assert.throws(() => monitor.reset(), mismatch);
  const hmr = browserEvents(before);
  hmr.response('document');
  hmr.monitor.begin();
  hmr.cdp.emit('Network.webSocketCreated');
  assert.throws(() => hmr.monitor.end(), mismatch);
});

function network(duration) {
  const clockId = 'cdp-network';
  const scope = { targetId: 'target-fixture' };
  return {
    observations: [{
      id: 'net-fixture', kind: 'network', sourceId: 'network', context: { ...scope, clockId }, startMs: 1, endMs: 1 + duration,
      metrics: { duration: measured(duration, 'ms', 'cdp-request-to-loading-finished') }, sourceRefs: [],
      data: { statusCode: 200, generatedPath: 'app.js', generatedLine: 1, generatedColumn: 0 },
    }],
    coverage: [{ sourceId: 'network', adapterVersion: '2', status: 'complete', scope, observedCount: 1,
      droppedCount: 0, reasons: [], interval: { clockId, startMs: 0, endMs: 200 },
      limits: { windowDefinition: 'workload-actions-and-settle' } }],
    clocks: [{ clockId, nativeUnit: 's', status: 'verified', method: 'cdp-renderer-timeticks', captureStartNative: 30 }],
  };
}

test('registered verification uses committed run and arm build identities across restart', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'debugger-build-identity-'));
  const store = await ArtifactStore.open(directory);
  let reopened;
  t.after(async () => {
    await (reopened ?? store).close();
    await rm(directory, { recursive: true, force: true });
  });
  const source = 'export const present = true;';
  const map = JSON.stringify({ version: 3, file: 'app.js', sources: ['main.ts'], sourcesContent: [source], names: [], mappings: 'AAAA' });
  const pinnedBefore = identifyBuild(origin, { ...descriptor, sourceMapSha256: hashBytes(map), staticIndexSha256: hashBytes('fixture static index') });
  const raw = plan();
  const registration = await registerCriteria(store, {
    ...raw, scenario: { ...raw.scenario, startUrl: origin + '/', reset: { mode: 'reload', cache: 'cold' } },
    captureProfile: baselineProfile, arms: { baseline: before.descriptor.revision, current: after.descriptor.revision },
    armBuildIds: { baseline: pinnedBefore.buildId, current: after.buildId }, metrics: raw.metrics.slice(0, 1),
  });
  const { criteriaId, scenarioId } = registration;
  const registered = await store.getCriteria(criteriaId);
  const input = {
    sessionId: 'session-local-fixture', scenarioId, scenarioHash: registered.contract.scenarioHash,
    captureMode: baselineProfile,
    environment: { browserVersion: 'fixture', backendVersion: 'fixture', backendSchemaHash: 'fixture',
      os: 'fixture', arch: 'fixture', hardware: {}, headless: true, viewport: {}, reset: {}, captureMode: baselineProfile },
  };
  const draft = (pin, arm, revision = pin?.descriptor.revision) => store.beginRun({
    ...input, revision, buildPin: pin, experiment: { criteriaRef: criteriaId, arm },
  });
  await assert.rejects(draft(pinnedBefore, 'current', after.descriptor.revision), mismatch);
  await assert.rejects(draft(undefined, 'baseline', descriptor.revision), mismatch);
  assert.deepEqual(await store.getCriteriaAttempts(criteriaId), { baseline: [], current: [] });

  const finish = async (pin, arm, duration) => {
    const { runId } = await draft(pin, arm);
    return store.finalizeRun(runId, {
      status: 'completed', durationMs: 150, assertions: [{ id: 'ready-check', kind: 'textVisible', status: 'pass' }],
      evidence: network(duration), buildObservation: { start: pin.buildId, end: pin.buildId },
    });
  };
  const baseline = await finish(pinnedBefore, 'baseline', 100);
  const current = await finish(after, 'current', 90);
  const legacy = await store.beginRun({ ...input, revision: descriptor.revision });
  await store.finalizeRun(legacy.runId, { status: 'completed' });
  assert.equal((await store.getRun(legacy.runId)).buildBinding, undefined);
  assert.deepEqual(publicManifest(await store.getRun(legacy.runId)).buildIdentity, { trust: 'declared' });
  const incomplete = await store.beginRun({ ...input, revision: descriptor.revision, buildPin: pinnedBefore });
  await store.close();

  reopened = await ArtifactStore.open(directory);
  assert.equal(buildTrust((await reopened.getRun(incomplete.runId)).buildBinding), 'unverified');
  assert.equal((await reopened.getRun(incomplete.runId)).status, 'interrupted');
  const bound = await reopened.getRun(baseline.runId);
  assert.equal(publicManifest(bound).buildIdentity.trust, 'verified');
  const evidence = await reopened.getEvidence(bound.runId);
  const staticResult = await queryStaticHotPaths(bound, evidence, {
    origin, revision: descriptor.revision, indexHash: hashBytes('wrong static DB'), files: [], skipped: {},
  });
  assert.equal(staticResult.staticSummary.reason, 'STATIC_BUILD_SCOPE_MISMATCH');
  const sourceMapDir = join(directory, 'map-fixture');
  await mkdir(sourceMapDir);
  await writeFile(join(sourceMapDir, 'main.ts'), source);
  await writeFile(join(sourceMapDir, 'app.js.map'), map);
  const inspectMap = () => reopened.inspect(bound.runId, 'net-fixture', { sourceMapDir });
  assert.equal((await inspectMap()).sourceMap.status, 'mapped');
  await writeFile(join(sourceMapDir, 'app.js.map'), map + '\n');
  assert.equal((await inspectMap()).sourceMap.status, 'unavailable');
  const binding = validateRegisteredSeries(registered, criteriaId, await reopened.getCriteriaAttempts(criteriaId),
    [bound.runId], [current.runId]);
  assertRegisteredAttempt(registered, binding, bound, 'baseline', 1);
  assert.throws(() => assertRegisteredAttempt(registered, { ...binding, criteriaHash: hashBytes('stale') }, bound, 'baseline', 1),
    { code: 'PRECONDITION_FAILED' });

  const first = { manifest: bound, evidence };
  const final = { manifest: await reopened.getRun(current.runId), evidence: await reopened.getEvidence(current.runId) };
  const options = { schemaVersion: 2, metricIds: ['network.duration.max'] };
  const comparison = { ...compare([first], [final], options), ...binding };
  assert.equal(comparison.metrics['network.duration.max'].baseline.attempts[0].scope.buildId, pinnedBefore.buildId);
  assert.equal(decideRegistered(comparison, registered, criteriaId).acceptanceStatus, 'pass');

  const invalid = { ...final, manifest: { ...final.manifest, buildBinding: { pin: after, start: after.buildId, mismatch: true } } };
  const invalidComparison = { ...compare([first], [invalid], options), ...binding };
  const decision = decideRegistered(invalidComparison, registered, criteriaId);
  assert.equal(decision.acceptanceStatus, 'inconclusive');
  assert.equal(decision.checks.find(item => item.criterionId === 'interventionRevisionsMatch').status, 'inconclusive');
  assert.equal(verify(invalidComparison, {}, {
    description: 'fixture', baselineRevision: before.descriptor.revision, currentRevision: after.descriptor.revision,
  }).intervention.revisionsMatch, false);

  const manifestPath = join(directory, 'runs', bound.runId, 'manifest.json');
  const tampered = JSON.parse(await readFile(manifestPath, 'utf8'));
  tampered.sessionId = 'session-tampered';
  await writeFile(manifestPath, JSON.stringify(tampered));
  await assert.rejects(reopened.getRun(bound.runId), { code: 'UNSAFE_ARTIFACT' });
  await writeFile(manifestPath, JSON.stringify(bound));
  await reopened.close();

  const client = new Client({ name: 'build-identity-fixture', version: '1.0.0' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL('../dist/cli.mjs', import.meta.url)), '--offline', '--store-dir', directory],
    stderr: 'pipe',
  });
  async function call(name, args) {
    const response = await client.callTool({ name, arguments: args }, { timeout: 5000 });
    assert.ok(!response.isError, JSON.stringify(response.structuredContent));
    return response.structuredContent;
  }
  async function job(name, args) {
    const { jobId } = await call(name, args);
    const deadline = performance.now() + 5000;
    do {
      const row = await call('debug_status', { jobId });
      if (row.terminal) {
        assert.equal(row.state, 'succeeded', JSON.stringify(row.error));
        return row.result;
      }
      await delay(20);
    } while (performance.now() < deadline);
    assert.fail(name + ' timed out');
  }

  await client.connect(transport, { timeout: 5000 });
  try {
    const { comparisonId } = await job('debug_compare', { baselineRunIds: [bound.runId], currentRunIds: [current.runId], criteriaRef: criteriaId });
    const result = await job('debug_verify', { comparisonId, criteriaRef: criteriaId });
    assert.equal(result.verdict, 'pass');
    const read = await call('debug_inspect', { runId: bound.runId, refId: result.verificationId, detail: 'evidence' });
    assert.equal(read.verification.checks.find(item => item.criterionId === 'interventionRevisionsMatch').status, 'pass');
    const manifest = await client.readResource({ uri: 'debug://runs/' + bound.runId + '/manifest' });
    assert.equal(JSON.parse(manifest.contents[0].text).buildIdentity.pin.buildId, pinnedBefore.buildId);
  } finally { await client.close(); }
});
