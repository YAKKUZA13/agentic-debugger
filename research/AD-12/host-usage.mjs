// Run outside the MCP process against an owner-selected session log.
import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

const fields = ['inputTokens', 'outputTokens', 'cachedReadTokens', 'cacheWriteTokens', 'reasoningTokens'];
const unavailable = reason => ({
  schemaVersion: 1, status: 'unavailable', reason, usage: null,
  contextPeakTokens: null, providerModel: null,
});

function count(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function readCounts(record = {}) {
  if (fields.some(key => record?.[key] != null && count(record[key]) === null)) return null;
  const values = Object.fromEntries(fields.map(key => [key, count(record?.[key])]));
  if (values.inputTokens === null || values.outputTokens === null) return null;
  return values;
}

function usage(values, { input = 'included', reasoning = 'included' } = {}) {
  const { inputTokens, outputTokens, cachedReadTokens, cacheWriteTokens, reasoningTokens } = values;
  const includedCache = input === 'included';
  const includedReasoning = reasoning === 'included';
  const comparableInputTokens = includedCache ? inputTokens
    : cachedReadTokens === null || cacheWriteTokens === null ? null : count(inputTokens + cachedReadTokens + cacheWriteTokens);
  const comparableOutputTokens = includedReasoning ? outputTokens
    : reasoningTokens === null ? null : count(outputTokens + reasoningTokens);
  if ((includedCache && cachedReadTokens !== null && cachedReadTokens > inputTokens) ||
      (includedReasoning && reasoningTokens !== null && reasoningTokens > outputTokens)) return null;
  return {
    ...values, comparableInputTokens, comparableOutputTokens,
    uncachedInputTokens: includedCache ? cachedReadTokens === null ? null : inputTokens - cachedReadTokens : inputTokens,
    comparableTotalTokens: comparableInputTokens === null || comparableOutputTokens === null
      ? null : count(comparableInputTokens + comparableOutputTokens),
    cacheHit: comparableInputTokens > 0 && cachedReadTokens !== null
      ? { numerator: cachedReadTokens, denominator: comparableInputTokens, ratio: cachedReadTokens / comparableInputTokens } : null,
    cost: null,
  };
}

function codexCounts(value) {
  return readCounts({
    inputTokens: value?.input_tokens, outputTokens: value?.output_tokens,
    cachedReadTokens: value?.cached_input_tokens, cacheWriteTokens: value?.cache_write_input_tokens,
    reasoningTokens: value?.reasoning_output_tokens,
  });
}

function sumCounts(previous, current) {
  if (!previous) return current;
  return Object.fromEntries(fields.map(key => [
    key, previous[key] === null || current[key] === null ? null : count(previous[key] + current[key]),
  ]));
}

function openCodeCounts(part) {
  const tokens = part?.tokens;
  return readCounts({
    inputTokens: tokens?.input, outputTokens: tokens?.output, reasoningTokens: tokens?.reasoning,
    cachedReadTokens: tokens?.cache?.read, cacheWriteTokens: tokens?.cache?.write,
  });
}

export async function collectHostUsage(source, rows, { input = 'included', reasoning = 'included' } = {}) {
  if (!['codex-rollout', 'codex-exec', 'opencode', 'request-usage'].includes(source)) return unavailable('Unsupported usage format');
  if (![input, reasoning].every(value => ['included', 'separate'].includes(value))) {
    return unavailable('Undeclared token accounting semantics');
  }

  let totals;
  const accounting = source === 'opencode' ? { input: 'separate', reasoning: 'separate' }
    : source === 'request-usage' ? { input, reasoning } : { input: 'included', reasoning: 'included' };
  let autoReviewTotals;
  let autoReviewRequests = 0;
  let retries = 0;
  let observed = 0;
  let missing = 0;
  let malformed = 0;
  let compactions = 0;
  let sessions = 0;
  const seen = new Set();

  for await (const line of rows) {
    if (!line.trim()) continue;
    let event;
    try {
      event = JSON.parse(line);
      if (!event || Array.isArray(event) || typeof event !== 'object') throw new Error();
    } catch { malformed += 1; continue; }

    let record;
    let review = false;
    let retry = false;
    if (source === 'codex-rollout') {
      if (event.type === 'session_meta' && ++sessions > 1) return unavailable('Expected a single session log');
      if (event.type === 'compacted') compactions += 1;
      if (event.type !== 'event_msg' || event.payload?.type !== 'token_count') continue;
      if (event.payload.info === null) continue;
      record = codexCounts(event.payload.info?.total_token_usage);
    } else if (source === 'codex-exec') {
      if (event.type === 'thread.started' && ++sessions > 1) return unavailable('Expected a single thread event log');
      if (event.type !== 'turn.completed') continue;
      record = codexCounts(event.usage);
    } else {
      const isOpenCode = source === 'opencode';
      if (isOpenCode ? event.type !== 'step_finish' : event.type !== 'request-usage') continue;
      const id = isOpenCode ? event.part?.id : event.requestId;
      if (typeof id !== 'string' || !id || seen.has(id)) return unavailable('Missing or duplicated request usage identifier');
      seen.add(id);
      // Review and retry attribution is only accepted from the explicit normalized request export.
      review = !isOpenCode && event.category === 'auto-review';
      retry = !isOpenCode && event.retry === true;
      record = isOpenCode ? openCodeCounts(event.part) : readCounts(event.usage);
    }
    observed += 1;
    if (!record || !usage(record, accounting)) { missing += 1; continue; }
    if (retry) retries += 1;
    if (review) {
      autoReviewTotals = sumCounts(autoReviewTotals, record);
      autoReviewRequests += 1;
      continue;
    }

    if (source === 'codex-rollout') {
      if (totals && fields.some(key => record[key] !== null && totals[key] !== null && record[key] < totals[key])) {
        return unavailable('Cumulative usage reset or mixed sessions');
      }
      totals = record;
    } else {
      totals = sumCounts(totals, record);
    }
  }

  const result = totals ? usage(totals, accounting) : null;
  const autoReviewUsage = autoReviewTotals ? usage(autoReviewTotals, accounting) : null;
  if ((!result && !autoReviewUsage) || (totals && !result) || (autoReviewTotals && !autoReviewUsage) || missing || malformed) return {
    ...unavailable('Missing, malformed or inconsistent usage records'), source, observed, missing, malformed,
  };
  return {
    schemaVersion: 1, status: 'available', source, observed, missing, malformed, usage: result,
    accounting,
    requestCount: source === 'request-usage' ? observed - autoReviewRequests : null,
    autoReview: autoReviewUsage ? { requestCount: autoReviewRequests, usage: autoReviewUsage } : null,
    retryCount: source === 'request-usage' ? retries : null,
    contextPeakTokens: null, providerModel: null,
    compactions: source === 'codex-rollout' ? compactions : null,
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [, , source, path, input, reasoning] = process.argv;
  if (!source || !path || (source === 'request-usage' && (!input || !reasoning))) {
    process.stderr.write('Usage: node host-usage.mjs <codex-rollout|codex-exec|opencode|request-usage> <log.ndjson> [included|separate] [included|separate]\n');
    process.exitCode = 2;
  } else {
    const lines = createInterface({ input: createReadStream(path), crlfDelay: Infinity });
    try {
      const result = await collectHostUsage(source, lines, { input, reasoning });
      process.stdout.write(JSON.stringify(result, null, 2) + '\n');
      if (result.status !== 'available') process.exitCode = 1;
    } finally { lines.close(); }
  }
}
