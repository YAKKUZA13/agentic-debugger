import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import test from 'node:test';
import { campaignBudgetProbe } from '../../../research/AD-13/simulate.mjs';

test('campaign budgets and circuit survive typed deadline, duplicate and interruption controls', async context => {
  const parent = await realpath(tmpdir());
  const directory = await mkdtemp(join(parent, 'agentic-ad13-test-'));
  context.after(async () => {
    const target = await realpath(directory);
    if (dirname(target) === parent && basename(target).startsWith('agentic-ad13-test-')) {
      await rm(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
  const result = await campaignBudgetProbe(directory);
  assert.deepEqual(result.failures.map(failure => failure.circuitOpen), [false, true]);
});
