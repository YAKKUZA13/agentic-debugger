import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runWorkflow } from '../../../skills/workflows.mjs';

const criteriaRef = `criteria-${'c'.repeat(64)}`;
const baseline = 'run-ebb7484f-d985-43ac-b8cf-459052590b52';
const current = 'run-9e2bb8fd-bec0-4aad-b48a-78db6ef5eadf';
const artifactId = `artifact-${'a'.repeat(64)}`;

test('verification workflow preserves criteria contract and refuses overrides before MCP calls', async () => {
  const input = { criteriaRef, baselineRunIds: [baseline], currentRunIds: [current] };
  await assert.rejects(runWorkflow('regression-verification', { ...input, criteria: {} }, {
    job: () => assert.fail('Unexpected MCP call'),
  }), /Unexpected workflow input field/);
  const result = await runWorkflow('regression-verification', input, {
    job: (name, args) => {
      assert.equal(name, 'debug_compare');
      assert.deepEqual(args, input);
      return { jobId: 'job-comparison', state: 'failed', error: { code: 'CRITERIA_IMMUTABLE' } };
    },
  });
  assert.equal(result.status, 'partial');
  assert.equal(result.comparison.errorCode, 'CRITERIA_IMMUTABLE');
});

test('three-snapshot workflow preserves completed partial stages and does not compare incomplete scopes', async () => {
  const result = await runWorkflow('memory-three-snapshots', { artifactId }, {
    call: (name, args) => {
      assert.equal(name, 'debug_memory');
      assert.deepEqual(args, { mode: 'read', artifactId });
      return { kind: 'three-snapshots', status: 'partial', stages: [{ stage: 'S0', artifactId }] };
    },
  });
  assert.equal(result.status, 'partial');
  assert.equal(result.result.stages[0].artifactId, artifactId);
  assert.equal(result.comparisons, undefined);
});
