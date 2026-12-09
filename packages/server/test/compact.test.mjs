import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compactInspection, inspectSection } from '../src/analysis/compact.mjs';
import { probeCompact } from '../../../research/R9/run-compression.mjs';

test('compact verification preserves all mandatory outcomes and exact sealed verdict', () => {
  const verification = {
    schemaVersion: 2, acceptanceStatus: 'fail', nativeVerificationStatus: 'fail', status: 'fail',
    comparisonId: 'comparison-bound', criteriaHash: 'criteria-checksum',
    checks: [
      { criterionId: 'known-failure', status: 'fail', reason: 'threshold miss', evidenceRefs: ['measured-proof', 'counterexample'] },
      { criterionId: 'missing-source', status: 'inconclusive', reason: 'No valid source' },
    ],
  };
  const input = { runId: 'run-bound', refId: 'verification-bound' };
  const view = compactInspection({ type: 'verification', verification }, input);
  assert.equal(view.verification.acceptanceStatus, 'fail');
  assert.equal(view.verification.nativeVerificationStatus, 'fail');
  assert.deepEqual(view.verification.checks.map(item => item.status), ['fail', 'inconclusive']);
  assert.deepEqual(view.verification.checks[0].evidenceRefs, ['measured-proof']);
  assert.equal(view.verification.checks[0].evidenceRefCount, 2);
  assert.deepEqual(inspectSection({ type: 'verification', verification }, { ...input, section: 'checks' }).rows, verification.checks);
});

test('public MCP reduces held-out compact responses with the selected scope and evidence intact', async () => {
  const result = await probeCompact();
  assert.equal(result.comparisons.length, 3);
  assert.ok(result.comparisons.every(item => item.preserved && item.repeatIdentical && item.compactBytes < item.detailBytes));
});
