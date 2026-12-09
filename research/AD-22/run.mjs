import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { ArtifactStore } from '../../packages/server/src/storage/store.mjs';

const root = resolve(import.meta.dirname, '..', '..');
const fixture = { schemaVersion: 1, name: 'resume-fixture', startUrl: 'http://127.0.0.1:4173/',
  steps: [{ id: 'ready', action: 'waitFor', condition: { kind: 'textVisible', text: 'Ready' } }],
  assertions: [{ id: 'no-errors', kind: 'noPageErrors' }] };
const plan = { scenario: fixture, arms: { baseline: 'base', current: 'proposed' }, captureProfile: 'standard',
  samplePlan: { attemptsPerArm: 1, minSuccessfulRunsPerVariant: 1 },
  metrics: [{ criterionId: 'improved-network', metricId: 'network.duration.max', definitionVersion: '1',
    operator: 'decreaseByAtLeast', value: 0.05, unit: 'ratio' }] };

async function connect(store) {
  const client = new Client({ name: 'agentic-debugger-resume-fixture', version: '1.0.0' });
  const transport = new StdioClientTransport({ command: process.execPath,
    args: [join(root, 'packages', 'server', 'dist', 'cli.mjs'), '--offline', '--store-dir', store], cwd: root, stderr: 'ignore' });
  try { await client.connect(transport, { timeout: 5000 }); }
  catch (error) { await client.close(); throw error; }
  return { client, transport };
}

async function call(client, name, args, expectedCode) {
  const result = await client.callTool({ name, arguments: args }, { timeout: 5000 });
  assert.equal(result.structuredContent?.error?.code, expectedCode, name);
  assert.equal(Boolean(result.isError), Boolean(expectedCode), name);
  return result.structuredContent;
}

async function register(client) {
  const { jobId } = await call(client, 'debug_criteria', { plan });
  const deadline = AbortSignal.timeout(6000);
  while (true) {
    const state = await call(client, 'debug_status', { jobId });
    if (state.terminal) {
      assert.equal(state.state, 'succeeded');
      return state.result;
    }
    await delay(50, undefined, { signal: deadline });
  }
}

async function killServer(connection) {
  const closed = new Promise(done => { connection.client.onclose = done; });
  const pid = connection.transport.pid;
  assert(Number.isSafeInteger(pid) && pid > 0);
  assert(process.kill(pid, 'SIGKILL'));
  const deadline = AbortSignal.timeout(6000);
  await Promise.race([closed, new Promise((_, reject) => deadline.addEventListener('abort', () => reject(deadline.reason), { once: true }))]);
}

async function reserveInOwnedChild(store, criteriaId) {
  const object = spawn(process.execPath, [fileURLToPath(import.meta.url), '--reserve-attempt', store, criteriaId],
    { cwd: root, windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'] });
  const lines = createInterface({ input: object.stdout });
  const exit = once(object, 'exit');
  try {
    const [line] = await once(lines, 'line', { signal: AbortSignal.timeout(6000) });
    return JSON.parse(line);
  } finally {
    lines.close();
    object.kill('SIGKILL');
    await exit;
  }
}

export async function researchResumeProbe(directory) {
  const store = join(directory, 'resume-store');
  let connection = await connect(store);
  const research = (action, expectedCode) => call(connection.client, 'debug_research', action, expectedCode);
  try {
    const receipts = {};
    const criteria = await register(connection.client);
    receipts.created = await research({ operation: 'create', goal: 'Resume an interrupted controlled diagnostic experiment' });
    const { researchId } = receipts.created;
    receipts.registered = await research({ operation: 'registerExperiment', researchId, expectedRevision: 1,
      criteriaId: criteria.criteriaId, maxWallMs: 120000 });
    await research({ operation: 'registerExperiment', researchId, expectedRevision: 2, criteriaId: criteria.criteriaId }, 'PRECONDITION_FAILED');
    await research({ operation: 'resume', researchId, expectedRevision: 2 }, 'PRECONDITION_FAILED');
    const checkpoint = { operation: 'checkpoint', researchId, expectedRevision: 2, phase: 'attempt-started', arm: 'baseline' };
    await research({ ...checkpoint, sessionId: `session-${randomUUID()}` }, 'SESSION_NOT_FOUND');
    receipts.checkpoint = await research(checkpoint);
    const initial = await research({ operation: 'read', researchId });
    const pending = initial.summary.experiment.pending;
    assert.equal(initial.summary.status, 'executing');
    const wallBefore = initial.summary.experiment.remainingWallMs;
    assert(pending?.attemptId);
    assert.equal(pending.reservedIndex, 1);

    await killServer(connection);
    const reservation = await reserveInOwnedChild(store, criteria.criteriaId);
    connection = await connect(store);
    const resume = { operation: 'resume', researchId, expectedRevision: 3, requestId: 'recover-after-crash' };
    receipts.resumed = await research(resume);
    assert.deepEqual(await research(resume), receipts.resumed);
    const recovered = await research({ operation: 'read', researchId, afterSequence: 3 });
    const restored = recovered.summary.experiment;
    assert.equal(recovered.summary.status, 'interrupted');
    assert.equal(restored.criteriaHash, criteria.criteriaHash);
    assert(restored.remainingWallMs > 0 && restored.remainingWallMs <= wallBefore);
    assert.equal(restored.needsSession, true);
    assert.equal(restored.pending, undefined);
    assert.equal(restored.lastReconciliation.runId, reservation.runId);
    assert.equal(restored.lastReconciliation.attemptId, pending.attemptId);
    assert.equal(restored.lastReconciliation.outcome, 'interrupted');
    assert.deepEqual(restored.nextAllowedActions, ['preflight', 'finish']);
    await research({ ...checkpoint, expectedRevision: 4 }, 'PRECONDITION_FAILED');

    receipts.unstartedCheckpoint = await research({ ...checkpoint, arm: 'current', expectedRevision: 4 });
    receipts.unstartedResume = await research({ operation: 'resume', researchId, expectedRevision: 5 });
    const missing = await research({ operation: 'read', researchId, afterSequence: 5 });
    assert.equal(missing.summary.experiment.lastReconciliation.outcome, 'reservation-unavailable');
    assert.equal(missing.summary.experiment.lastReconciliation.runId, undefined);
    await research({ operation: 'finish', researchId, expectedRevision: 6, verificationId: `verification-${'1'.repeat(64)}` }, 'ARTIFACT_NOT_FOUND');
    receipts.paused = await research({ operation: 'checkpoint', researchId, expectedRevision: 6, phase: 'paused' });
    await research({ ...checkpoint, arm: 'current', expectedRevision: 7 }, 'PRECONDITION_FAILED');
    receipts.resumedFromPause = await research({ operation: 'resume', researchId, expectedRevision: 7 });
    const followed = await research({ operation: 'read', researchId, afterSequence: 6 });
    assert.equal(followed.summary.status, 'experiment-planned');
    assert.equal(followed.summary.experiment.lastReconciliation.outcome, 'reservation-unavailable');
    assert(followed.summary.experiment.remainingWallMs <= restored.remainingWallMs);

    const ledgerResource = await connection.client.readResource({ uri: `debug://criteria/${criteria.criteriaId}` });
    const ledger = JSON.parse(ledgerResource.contents[0].text).attempts;
    assert.deepEqual(ledger.baseline, [reservation.runId]);
    assert.deepEqual(ledger.current, []);
    return { schemaVersion: 1, researchId, receipts, criteria, restored, pendingWithoutReservation: missing.summary.experiment.lastReconciliation,
      ledger, afterPause: followed.summary.status, forcedTerminations: ['initial MCP stdio server', 'attempt producer owning artifact store'],
      modelComparison: 'not-run', platform: process.platform, arch: process.arch, node: process.version };
  } finally { await connection.client.close(); }
}

async function reserveAttempt(directory, criteriaRef) {
  const store = await ArtifactStore.open(directory);
  const registered = await store.getCriteria(criteriaRef);
  const contract = registered.contract;
  const { runId } = await store.beginRun({ sessionId: `session-${randomUUID()}`, scenarioId: contract.scenarioId,
    scenarioHash: contract.scenarioHash, captureMode: contract.captureProfile, revision: contract.arms.baseline,
    environment: {}, experiment: { criteriaRef, arm: 'baseline' } });
  console.log(JSON.stringify({ runId }));
  process.stdin.resume();
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  if (process.argv[2] === '--reserve-attempt') await reserveAttempt(process.argv[3], process.argv[4]);
  else {
    const output = resolve(process.argv[2] ?? 'artifacts/AD-22');
    await mkdir(output, { recursive: true });
    const directory = await mkdtemp(join(output, 'run-'));
    const result = await researchResumeProbe(directory);
    await writeFile(join(directory, 'result.json'), `${JSON.stringify(result, null, 2)}\n`);
    console.log(join(directory, 'result.json'));
  }
}
