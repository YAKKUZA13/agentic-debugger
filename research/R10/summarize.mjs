import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const path = process.argv[2];
const sensitivityDirectory = process.argv[3];
assert(path, 'Usage: node research/R10/summarize.mjs <R10 result JSON> [directory containing both published packet files]');
const report = JSON.parse(await readFile(path, 'utf8'));
const median = values => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return (sorted[Math.floor((sorted.length - 1) / 2)] + sorted[Math.ceil((sorted.length - 1) / 2)]) / 2;
};
const count = (rows, key) => Object.fromEntries([...new Set(rows.map(row => row[key]))].map(value =>
  [value, rows.filter(row => row[key] === value).length]));

function measures(task, arm) {
  const slots = report.trials.filter(row => row.task === task && row.arm === arm);
  const started = slots.filter(row => row.status !== 'not-run');
  const completed = started.filter(row => row.status === 'complete');
  const graded = completed.filter(row => row.grade);
  const keys = new Set(graded.flatMap(row => Object.keys(row.grade.checks)));
  const use = completed.map(row => row.usage?.usage).filter(Boolean);
  return { scheduled: slots.length, attempted: started.length, completed: completed.length, statuses: count(slots, 'status'),
    fullyCorrect: graded.filter(row => row.grade.correct).length, graded: graded.length,
    checks: Object.fromEntries([...keys].map(key => [key, { correct: graded.filter(row => row.grade.checks[key]).length, total: graded.length }])),
    unsupportedClaims: graded.flatMap(row => row.grade.unsupported).length,
    measuredTurnUsage: use.length,
    masterInputMedian: median(use.map(row => row.comparableInputTokens).filter(Number.isFinite)),
    masterOutputMedian: median(use.map(row => row.comparableOutputTokens).filter(Number.isFinite)),
    masterTotalMedian: median(use.map(row => row.comparableTotalTokens).filter(Number.isFinite)),
    wallMedianMs: median(completed.map(row => row.wallMs).filter(Number.isFinite)) };
}

const result = { status: report.status,
  tasks: Object.fromEntries(Object.keys(report.tasks).map(task => [task, Object.fromEntries(['A', 'B', 'C'].map(arm => [arm, measures(task, arm)]))])),
  nativeAttempts: report.trials.filter(row => row.arm === 'C' && row.status !== 'not-run').map(row => ({ task: row.task,
    attemptStatus: row.status, launched: row.observedAgentLaunch, received: row.observedNativeWait, toolEvents: row.toolEvents })),
};
if (sensitivityDirectory) {
  const { join } = await import('node:path');
  function collect(value, targets) {
    if (!value || typeof value !== 'object') return;
    for (const [key, nested] of Object.entries(value)) {
      if (['artifactId', 'observationId'].includes(key) && typeof nested === 'string') targets.add(nested);
      else collect(nested, targets);
    }
  }
  const contrasts = [];
  for (const task of Object.keys(report.tasks)) {
    const packets = JSON.parse(await readFile(join(sensitivityDirectory, 'packet-' + task + '.json'), 'utf8'));
    for (const row of report.trials.filter(item => item.task === task && item.status === 'complete' && item.grade)) {
      const packetReferences = new Set(packets.references);
      collect(packets[row.arm === 'A' ? 'detailed' : 'aggregated'], packetReferences);
      if (!row.grade.checks.references && row.answer.references?.length && row.answer.references.every(ref => packetReferences.has(ref))) {
        contrasts.push({ round: row.round, task, arm: row.arm, referenceCheckWouldPass: true });
      }
    }
  }
  result.postHocReferenceSensitivity = contrasts;
}
console.log(JSON.stringify(result, null, 2));
