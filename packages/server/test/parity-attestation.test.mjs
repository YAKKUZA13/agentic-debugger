import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { plan } from '../../../research/C34/run.mjs';
import { identifyBuild } from '../src/evidence/build-identity.mjs';
import { semanticHash } from '../src/evidence/index.mjs';
import { ArtifactStore } from '../src/storage/store.mjs';

const cli = fileURLToPath(new URL('../dist/cli.mjs', import.meta.url));

test('stdio imports scoped signed parity, retains native status, and rejects invalid artifacts', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'app-parity-fixture-'));
  t.after(() => rm(directory, { force: true, recursive: true }));
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const authority = 'local-fixture';
  const runnerOption = authority + ':' + publicKey.export({ type: 'spki', format: 'der' }).subarray(-32).toString('hex');
  const origin = 'http://127.0.0.1:8080';
  const experiment = {
    ...plan(), metrics: [], externalParity: [{
      criterionId: 'render-output', authority, method: 'fixture-digest', arm: 'current',
      predicate: { operator: 'equals', expected: semanticHash([1, 2, 3]) },
    }],
  };
  const pins = Object.fromEntries(Object.entries(experiment.arms).map(([arm, revision]) => [arm, identifyBuild(origin, {
    revision, worktreeSha256: semanticHash(arm), assetManifestSha256: semanticHash(revision),
  })]));
  experiment.armBuildIds = { baseline: pins.baseline.buildId, current: pins.current.buildId };

  async function stdio(work) {
    const client = new Client({ name: 'app-parity-fixture', version: '1' });
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: [cli, '--offline', '--store-dir', directory, '--trust-parity-runner', runnerOption],
    }));
    async function job(name, args) {
      const call = (tool, values) => client.callTool({ name: tool, arguments: values }, { timeout: 5000 });
      const queued = await call(name, args);
      assert.ok(!queued.isError, JSON.stringify(queued.structuredContent));
      const { jobId } = queued.structuredContent;
      const deadline = performance.now() + 5000;
      while (performance.now() < deadline) {
        const { structuredContent: status } = await call('debug_status', { jobId });
        if (status.terminal) return status;
        await delay(15);
      }
      assert.fail('Fixture job did not finish');
    }
    const resource = async uri => JSON.parse((await client.readResource({ uri })).contents[0].text);
    try { return await work(job, resource); } finally { await client.close(); }
  }

  const registration = await stdio(async job => {
    const untrusted = { ...experiment, externalParity: [{ ...experiment.externalParity[0], authority: 'untrusted' }] };
    assert.equal((await job('debug_criteria', { plan: untrusted })).error.code, 'PRECONDITION_FAILED');
    const result = await job('debug_criteria', { plan: experiment });
    assert.equal(result.state, 'succeeded');
    return result.result;
  });
  const criteriaRef = registration.criteriaId;
  const store = await ArtifactStore.open(directory);
  let scenarioHash, baseline, current;
  try {
    ({ contract: { scenarioHash } } = await store.getCriteria(criteriaRef));
    async function attempt(arm) {
      const pin = pins[arm];
      const { runId } = await store.beginRun({
        sessionId: 'session-local-fixture', scenarioId: registration.scenarioId, scenarioHash,
        revision: pin.descriptor.revision, captureMode: experiment.captureProfile, buildPin: pin,
        experiment: { criteriaRef, arm }, environment: {
          browserVersion: 'fixture', backendVersion: 'fixture', backendSchemaHash: 'fixture',
          os: 'fixture', arch: 'fixture', hardware: {}, headless: true, viewport: {}, reset: {},
          captureMode: experiment.captureProfile,
        },
      });
      await store.finalizeRun(runId, {
        status: 'completed', durationMs: 150, assertions: [{ id: 'ready-check', kind: 'textVisible', status: 'pass' }],
        steps: [{ id: 'ready-step', status: 'pass' }], buildObservation: { start: pin.buildId, end: pin.buildId },
      });
      return [runId];
    }
    baseline = await attempt('baseline');
    current = await attempt('current');
  } finally { await store.close(); }

  function signed(changes = {}) {
    const payload = {
      schemaVersion: 1, criteriaRef, scenarioHash, arm: 'current', buildId: pins.current.buildId,
      authority, method: 'fixture-digest', criterionId: 'render-output', value: semanticHash([1, 2, 3]), ...changes,
    };
    const digest = semanticHash(payload);
    return { payload, digest, signature: sign(null, Buffer.from(digest, 'hex'), privateKey).toString('hex') };
  }
  await stdio(async (job, resource) => {
    const comparison = await job('debug_compare', { baselineRunIds: baseline, currentRunIds: current, criteriaRef });
    assert.equal(comparison.state, 'succeeded');
    const { comparisonId } = comparison.result;
    async function decision(attestationRefs) {
      const done = await job('debug_verify', { comparisonId, criteriaRef, ...(attestationRefs && { attestationRefs }) });
      assert.equal(done.state, 'succeeded');
      return resource('debug://verifications/' + done.result.verificationId);
    }
    for (const artifact of [
      { ...signed(), digest: '0'.repeat(64) },
      { ...signed(), signature: '0'.repeat(128) },
      signed({ buildId: pins.baseline.buildId }), signed({ scenarioHash: '0'.repeat(64) }),
    ]) {
      assert.equal((await job('debug_import_attestation', { artifact })).error.code, 'PRECONDITION_FAILED');
    }
    const missing = await decision();
    assert.equal(missing.nativeVerificationStatus, 'pass', JSON.stringify(missing));
    assert.equal(missing.acceptanceStatus, 'inconclusive');
    assert.equal(missing.externalParity[0].status, 'inconclusive');
    const artifact = signed();
    const good = (await job('debug_import_attestation', { artifact })).result.attestationId;
    assert.deepEqual(await resource('debug://attestations/' + good), artifact);
    const passing = await decision([good]);
    assert.equal(passing.acceptanceStatus, 'pass');
    assert.deepEqual(passing.externalParity[0].evidenceRefs, [good]);
    const bad = (await job('debug_import_attestation', { artifact: signed({ value: semanticHash([1, 2, 4]) }) })).result.attestationId;
    const mismatch = await decision([good, bad]);
    assert.equal(mismatch.nativeVerificationStatus, 'pass');
    assert.equal(mismatch.externalParity[0].status, 'fail');
    assert.equal(mismatch.acceptanceStatus, 'fail');
  });
});
