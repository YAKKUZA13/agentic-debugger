import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { collectHostUsage } from '../../../research/AD-12/host-usage.mjs';

const rows = async name => (await readFile(new URL('../../../research/AD-12/' + name + '.ndjson', import.meta.url), 'utf8')).split('\n');

test('Codex cumulative rollout avoids duplicate usage, preserves reasoning and knows cache denominator', async () => {
  const result = await collectHostUsage('codex-rollout', await rows('codex-rollout'));
  assert.equal(result.status, 'available');
  assert.equal(result.observed, 3);
  assert.equal(result.compactions, 1);
  assert.equal(result.requestCount, null);
  assert.equal(result.usage.comparableTotalTokens, 137);
  assert.equal(result.usage.reasoningTokens, 9);
  assert.equal(result.usage.cacheWriteTokens, null);
  assert.deepEqual(result.usage.cacheHit, { numerator: 48, denominator: 120, ratio: 0.4 });
  assert.ok(!JSON.stringify(result).includes('secret-canary'));
});

test('exported step/request fixture supports separately accounted cache and reasoning', async () => {
  const result = await collectHostUsage('request-usage', await rows('requests'), { input: 'separate', reasoning: 'separate' });
  assert.equal(result.status, 'available');
  assert.equal(result.requestCount, 2);
  assert.equal(result.usage.uncachedInputTokens, 80);
  assert.equal(result.usage.comparableInputTokens, 110);
  assert.equal(result.usage.comparableOutputTokens, 14);
  assert.equal(result.usage.comparableTotalTokens, 124);
  assert.equal(result.usage.cost, null);
});

test('missing local counters and old exec fields are unavailable rather than zero', async () => {
  const missing = await collectHostUsage('request-usage', ['{"type":"request-usage","requestId":"local-1","usage":null}']);
  assert.equal(missing.status, 'unavailable');
  assert.equal(missing.usage, null);
  const old = await collectHostUsage('codex-exec', ['{"type":"turn.completed","usage":{"input_tokens":10,"output_tokens":0}}']);
  assert.equal(old.usage.outputTokens, 0);
  assert.equal(old.usage.reasoningTokens, null);
  assert.equal(old.usage.cacheHit, null);
});

test('mixed cumulative sessions and duplicate step IDs do not produce a total', async () => {
  const sample = await rows('codex-rollout');
  assert.equal((await collectHostUsage('codex-rollout', [...sample, sample[0]])).status, 'unavailable');
  const steps = await rows('requests');
  assert.equal((await collectHostUsage('request-usage', [...steps, steps[0]])).status, 'unavailable');
});

test('synthetic Codex exec turns keep input, output and cached usage separate', async () => {
  const first = JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 110, output_tokens: 8, cached_input_tokens: 40 } });
  const second = JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 90, output_tokens: 7, cached_input_tokens: 30 } });
  const { usage } = await collectHostUsage('codex-exec', [first, second]);
  assert.deepEqual([usage.inputTokens, usage.outputTokens, usage.cachedReadTokens, usage.uncachedInputTokens], [200, 15, 70, 130]);
});

test('synthetic OpenCode steps account separately for cache reads, writes and reasoning', async () => {
  const steps = [
    { type: 'step_finish', part: { id: 'step-1', tokens: { input: 10, output: 4, reasoning: 3, cache: { read: 8, write: 0 } } } },
    { type: 'step_finish', part: { id: 'step-2', tokens: { input: 5, output: 1, reasoning: 2, cache: { read: 0, write: 6 } } } },
  ].map(row => JSON.stringify(row));
  const result = await collectHostUsage('opencode', steps);
  assert.equal(result.usage.comparableInputTokens, 29);
  assert.equal(result.usage.comparableOutputTokens, 10);
  assert.equal(result.usage.comparableTotalTokens, 39);
  assert.equal(result.usage.cost, null);
  assert.equal(result.providerModel, null);
  assert.equal(result.contextPeakTokens, null);
  assert.equal((await collectHostUsage('opencode', [steps[0], steps[0]])).status, 'unavailable');
});

test('normalized local usage counts billed retries, groups auto-review separately and drops raw identifiers', async () => {
  const requests = [
    { agent: 'private-agent-A', usage: { inputTokens: 10, outputTokens: 4 } },
    { agent: 'private-agent-B', usage: { inputTokens: 20, outputTokens: 2 }, retry: true },
    { agent: 'private-agent-review', usage: { inputTokens: 5, outputTokens: 1 }, category: 'auto-review' },
  ].map((row, index) => JSON.stringify({ type: 'request-usage', requestId: 'private-request-' + index, ...row }));
  const result = await collectHostUsage('request-usage', requests);
  assert.equal(result.usage.comparableTotalTokens, 36);
  assert.equal(result.usage.cachedReadTokens, null);
  assert.equal(result.autoReview.usage.comparableTotalTokens, 6);
  assert.equal(result.retryCount, 1);
  assert.equal(result.requestCount, 2);
  assert.doesNotMatch(JSON.stringify(result), /private-/);
  for (const value of [-1, 0.1, '1', Number.MAX_SAFE_INTEGER + 1]) {
    const bad = JSON.stringify({ type: 'request-usage', requestId: 'invalid', usage: { inputTokens: 2, outputTokens: 1, cachedReadTokens: value } });
    assert.equal((await collectHostUsage('request-usage', [bad])).status, 'unavailable');
  }
});
