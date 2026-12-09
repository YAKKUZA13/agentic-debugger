import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import test from 'node:test';
import { researchJournalProbe } from '../../../research/AD-14/run.mjs';

test('research journal replays a killed stdio process, rejects stale writers and verifies committed evidence', async context => {
  const parent = await realpath(tmpdir());
  const directory = await mkdtemp(join(parent, 'agentic-ad14-test-'));
  context.after(async () => {
    const target = await realpath(directory);
    if (dirname(target) === parent && basename(target).startsWith('agentic-ad14-test-')) {
      await rm(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
  const result = await researchJournalProbe(directory);
  assert.equal(result.finalRevision, 3);
});
