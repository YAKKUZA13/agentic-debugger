import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';

const archived = file => new URL('../R7/' + file, import.meta.url);

const ordered = values => values.toSorted((a, b) => a - b);
const nearest = (sorted, p) => sorted[Math.ceil(sorted.length * p) - 1] ?? null;
function median(sorted) {
  if (!sorted.length) return null;
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function summarize(values) {
  const sorted = ordered(values);
  return {
    median: median(sorted),
    iqr: sorted.length ? [nearest(sorted, 0.25), nearest(sorted, 0.75)] : null,
    minimum: sorted[0] ?? null,
    maximum: sorted.at(-1) ?? null,
  };
}

function readArm(arm, workload) {
  const probe = arm.measurements;
  if (arm.functional !== true || arm.error || probe?.status !== 'ready' ||
      !Array.isArray(probe.timestamps)) return null;
  if (arm.mode === 'baseline' && (arm.capture?.status !== 'completed' || arm.capture.trace !== false)) return null;

  const intervals = probe.timestamps.slice(1).map((mark, index) => mark - probe.timestamps[index]);
  if (intervals.length < 100 || !intervals.every(interval => Number.isFinite(interval) && interval > 0)) return null;
  const catalog = workload === 'catalog';
  if (catalog ? probe.operations !== 24 : probe.markers !== 302) return null;
  const elapsed = catalog ? probe.operationWallMs : probe.timestamps.at(-1) - probe.timestamps[0];
  if (!Number.isFinite(elapsed) || elapsed <= 0) return null;

  const sorted = ordered(intervals);
  return {
    n: sorted.length,
    p50Ms: nearest(sorted, 0.50),
    p95Ms: nearest(sorted, 0.95),
    p99Ms: nearest(sorted, 0.99),
    maxMs: sorted.at(-1),
    throughputPerSecond: (catalog ? probe.operations : intervals.length) * 1000 / elapsed,
  };
}

function pairReport(blocks) {
  const deltas = blocks.flatMap(block => block.delta ? [block.delta] : []);
  return {
    valid: deltas.length,
    frameP95Delta: summarize(deltas.map(delta => delta.p95)),
    throughputDrop: summarize(deltas.map(delta => delta.throughputDrop)),
  };
}

async function replay(file, study, expected, seed) {
  const bytes = await readFile(file);
  const source = JSON.parse(bytes);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  assert.equal(source.study, study);
  assert.equal(source.seed, seed);
  assert.deepEqual(source.acceptance, {
    pairCount: expected, maxP95Perturbation: 0.05, maxThroughputDrop: 0.05, minimumIntervals: 100,
  });

  const workloads = {};
  for (const workload of ['catalog', 'webgl']) {
    const work = source.work[workload];
    assert.equal(work.blocks.length, expected);
    const blocks = work.blocks.map((block, index) => {
      assert.equal(block.index, index + 1);
      const order = block.arms.map(arm => arm.mode);
      assert.deepEqual(order.toSorted(), ['baseline', 'reference']);
      const arms = Object.fromEntries(block.arms.map(arm => {
        const metrics = readArm(arm, workload);
        assert.equal(Boolean(metrics), arm.eligible);
        return [arm.mode, metrics];
      }));
      const { baseline, reference } = arms;
      const delta = baseline && reference ? {
        p95: baseline.p95Ms / reference.p95Ms - 1,
        throughputDrop: 1 - baseline.throughputPerSecond / reference.throughputPerSecond,
      } : undefined;
      assert.deepEqual(delta, block.delta);
      return { index: block.index, order, arms, delta };
    });
    assert.equal(blocks.filter(block => block.order[0] === 'reference').length, Math.ceil(expected / 2));
    const report = pairReport(blocks);
    const warmup = readArm(work.warmup, workload);
    assert.equal(Boolean(warmup), work.warmup.eligible);
    const meetsThresholds = Math.abs(report.frameP95Delta.median) <= 0.05 && report.throughputDrop.median <= 0.05;
    const verdict = !warmup || report.valid !== expected ? 'inconclusive'
      : study === 'pilot' ? 'pilot-only' : meetsThresholds ? 'pass' : 'fail';
    assert.deepEqual({ ...report, blockCount: blocks.length, verdict }, work.statistics);
    workloads[workload] = { ...report, r7Verdict: verdict, warmup, blocks };
  }
  return { file: String(file), sha256, study, seed, revision: source.baseRevision, environment: source.environment, workloads };
}

async function replayOverlap(formal) {
  const overlap = JSON.parse(await readFile(archived('webgl-overlap-sensitivity.json')));
  assert.equal(overlap.sourceSha256, formal.sha256);
  assert.deepEqual(overlap.omittedBlockIndices, [7, 8, 9, 10]);
  const sensitivity = pairReport(formal.workloads.webgl.blocks.filter(block => !overlap.omittedBlockIndices.includes(block.index)));
  assert.deepEqual({
    n: sensitivity.valid,
    medianP95Delta: sensitivity.frameP95Delta.median,
    medianThroughputDrop: sensitivity.throughputDrop.median,
  }, overlap.sensitivity);
  return {
    status: 'contaminated',
    sensitivityOnly: true,
    omittedBlockIndices: overlap.omittedBlockIndices,
    ...sensitivity,
  };
}

const input = process.argv.slice(2);
assert(input.length === 0 || input.length === 2,
  'Usage: node research/OVERHEAD/replay-r7.mjs [<pilot-result.json> <formal-result.json>]');
const historical = input.length === 0;
const pilot = await replay(input[0] ?? archived('pilot-win-x64.json'), 'pilot', 5, 0x7bc690ef);
const formal = await replay(input[1] ?? archived('formal-win-x64.json'), 'formal', 10, 0x1aba2031);
console.log(JSON.stringify({
  status: historical ? 'historical-replay' : 'local-replay',
  leaseVerified: false,
  comparison: 'baseline browser observers versus connected reference with shared fixture probe',
  pilot,
  formal,
  webglOverlap: historical ? await replayOverlap(formal) : undefined,
}, null, 2));
