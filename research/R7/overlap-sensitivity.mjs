import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';

const [file, observedEnd, ...exclusions] = process.argv.slice(2);
assert(file && observedEnd && exclusions.length,
  'Usage: node research/R7/overlap-sensitivity.mjs <formal-result> <original-result-mtime-utc> <excluded-webgl-block>...');
const bytes = await readFile(file);
const result = JSON.parse(bytes);
const blocks = result.work.webgl.blocks;
const omitted = new Set(exclusions.map(Number));
let end = Date.parse(observedEnd);
assert(Number.isFinite(end) && [...omitted].every(index => blocks.some(block => block.index === index)));

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  if (!sorted.length) return null;
  return (sorted[Math.floor((sorted.length - 1) / 2)] + sorted[Math.ceil((sorted.length - 1) / 2)]) / 2;
}

const reconstructed = [];
for (const block of [...blocks].reverse()) {
  const duration = block.arms.reduce((sum, arm) => sum + arm.elapsedMs, 0);
  reconstructed.unshift({ block: block.index, approximateStartUtc: new Date(end - duration).toISOString(),
    approximateEndUtc: new Date(end).toISOString(), delta: block.delta });
  end -= duration;
}
const sensitivity = blocks.filter(block => !omitted.has(block.index) && block.delta);
console.log(JSON.stringify({ kind: 'exploratory-overlap-sensitivity',
  sourceSha256: createHash('sha256').update(bytes).digest('hex'), originalResultMtimeUtc: observedEnd,
  reconstruction: 'Backward from the original result file write time and observed arm elapsed times. Cumulative writes, final close and setup introduce timing uncertainty.',
  reconstructed, omittedBlockIndices: [...omitted], original: result.work.webgl.statistics,
  sensitivity: { n: sensitivity.length, medianP95Delta: median(sensitivity.map(block => block.delta.p95)),
    medianThroughputDrop: median(sensitivity.map(block => block.delta.throughputDrop)) },
  inference: 'This exploratory subset does not change the frozen formal denominator or establish a clean measurement environment.',
}, null, 2));
