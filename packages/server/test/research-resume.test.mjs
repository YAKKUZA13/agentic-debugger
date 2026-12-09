import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import test from 'node:test';
import { researchResumeProbe } from '../../../research/AD-22/run.mjs';

test('research resume reconciles a reserved interrupted attempt without creating another', async context => {
  const parent = await realpath(tmpdir());
  const directory = await mkdtemp(join(parent, 'agentic-ad22-test-'));
  context.after(async () => {
    const target = await realpath(directory);
    if (dirname(target) === parent && basename(target).startsWith('agentic-ad22-test-')) {
      await rm(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
  const result = await researchResumeProbe(directory);
  assert.equal(result.ledger.baseline.length, 1);
  assert.deepEqual(result.ledger.current, []);
});
