import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { hosted, prepare } from './model-pilot.mjs';

const [executable, output, model = 'gpt-6.2-sol', mode = 'pairs'] = process.argv.slice(2);
assert.ok(executable && output && /^[\w.-]+$/.test(model) && ['smoke', 'pairs'].includes(mode),
  'Usage: node codex-pairs.mjs <Codex executable> <output> [model] [smoke|pairs]');
const root = resolve(output);
await mkdir(root, { recursive: true });
const directory = await mkdtemp(join(root, 'run-'));
const cases = [
  { sample: 97, acceptance: 'fail' },
  { sample: 92, acceptance: 'inconclusive' },
  { sample: 95, acceptance: 'inconclusive' },
];
const report = {
  host: execFileSync(executable, ['--version'], { encoding: 'utf8', timeout: 5000 }).trim(),
  model, mode, workload: 'synthetic saved C34 verification', maxSecondsPerTrial: 75, trials: [],
};
const outputPath = join(directory, 'result.json');
const save = () => writeFile(outputPath, JSON.stringify(report, null, 2) + '\n');

async function trial(arm, pair, { sample, acceptance }) {
  const path = await mkdtemp(join(directory, arm + '-'));
  const fixture = await prepare(path, sample);
  const run = await hosted(executable, model, arm, fixture, path, { oracle: { acceptance, network: (sample - 100) / 100 } });
  const evidenceDirectory = path.slice(directory.length + 1);
  report.trials.push({ pair, sample, criteriaHash: fixture.criteriaHash, evidenceDirectory, ...run });
  await save();
  console.log(JSON.stringify({ pair, arm, status: run.status, grade: run.grade?.passed ?? null,
    audit: run.server.savedChain, calls: run.calls.length, flags: run.dispatchFlags, stderr: run.stderrFlags,
    errorEvents: run.errorEvents, usage: run.usage?.usage }));
  return run;
}

try {
  const smoke = await trial('script-first', 0, cases[0]);
  if (mode === 'pairs' && smoke.server.savedChain && !smoke.forbiddenToolObserved) {
    for (const [index, scenario] of cases.entries()) {
      const order = index % 2 ? ['script-first', 'text-only'] : ['text-only', 'script-first'];
      for (const arm of order) await trial(arm, index + 1, scenario);
    }
  }
} finally {
  await save();
  console.log(outputPath);
}
