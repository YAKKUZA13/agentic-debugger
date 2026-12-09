import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { JobManager } from '../src/jobs.mts';

async function temporaryStore(context) {
  const parent = await realpath(tmpdir());
  const directory = await mkdtemp(join(parent, 'agentic-jobs-test-'));
  context.after(async () => {
    const target = await realpath(directory);
    if (dirname(target) === parent && basename(target).startsWith('agentic-jobs-test-')) await rm(target, { recursive: true, force: true });
  });
  return directory;
}

test('job ids are idempotent and cancellation becomes terminal after cleanup', async context => {
  const manager = await JobManager.open(await temporaryStore(context));
  const args = { sessionId: 'session-local', requestId: 'once', scenario: { name: 'catalog' } };
  let finish;
  let started;
  const waitForStart = new Promise(resolve => { started = resolve; });
  const finishCleanup = new Promise(resolve => { finish = resolve; });
  let executes = 0;
  const job = await manager.submit('record', args, async (signal, phase) => {
    executes++;
    phase('capture');
    started();
    try { await delay(10_000, undefined, { signal }); }
    finally { await finishCleanup; }
  });
  await waitForStart;
  const repeat = await manager.submit('record', args, () => assert.fail('Retransmitted request ran twice'));
  assert.equal(repeat.jobId, job.jobId);
  await assert.rejects(manager.submit('record', { ...args, scenario: { name: 'changed' } }, () => {}), { code: 'CONFLICT' });
  await assert.rejects(manager.submit('record', { ...args, requestId: 'different' }, () => {}), { code: 'BUSY' });
  assert.equal(manager.cancel(job.jobId).state, 'cancelling');
  assert.equal(manager.status(job.jobId).terminal, false);
  finish();
  await manager.shutdown();
  assert.equal(manager.status(job.jobId).state, 'cancelled');
  assert.equal(executes, 1);
});

test('job journal converts prior live records to interrupted and validates its schema', async context => {
  const directory = await temporaryStore(context);
  const path = join(directory, 'jobs.json');
  const jobId = 'job-12345678-1234-1234-1234-123456789abc';
  await writeFile(path, JSON.stringify([{ jobId, state: 'running', phase: 'capture', elapsedMs: 42, terminal: false }]));
  const manager = await JobManager.open(directory);
  assert.deepEqual(manager.status(jobId), { jobId, state: 'interrupted', elapsedMs: 42, terminal: true });
  await manager.shutdown();
  assert.equal(JSON.parse(await readFile(path, 'utf8'))[0].state, 'interrupted');
  await writeFile(path, '[null]');
  await assert.rejects(JobManager.open(directory), { code: 'UNSAFE_ARTIFACT' });
});
