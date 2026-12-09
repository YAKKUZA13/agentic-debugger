import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';

const [input, output] = process.argv.slice(2);
assert.ok(input && output, 'Usage: node research/AD-36/summarize.mjs <raw-result> <summary>');
const raw = JSON.parse(readFileSync(input, 'utf8'));
assert.equal(raw.schemaVersion, 1);

function median(values) {
  if (!values.length) return null;
  const sorted = values.toSorted((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function reportEngine(engine) {
  const fresh = raw.fresh.filter(trial => trial.engine === engine).map(trial => {
    const { trial: order, status, error, indexMs, indexBytes, analyzeMs, inputMs, loadMs, wallMs } = trial;
    return { order, status, error, wallMs, indexMs, indexBytes, analyzeMs, inputMs, loadMs, scanMs: trial.samples?.[0]?.scanMs };
  });
  const repeat = raw.repeated[engine];
  const repeated = (repeat.samples ?? []).map(({ status = 'succeeded', scanMs, analyzeMs, error }) =>
    ({ status, wallMs: scanMs ?? analyzeMs, error }));
  const freshSucceeded = fresh.filter(sample => sample.status === 'succeeded');
  return {
    fresh, repeated, repeatedStatus: repeat.status, repeatedError: repeat.error,
    freshMedianMs: median(freshSucceeded.map(sample => sample.wallMs)),
    repeatedMedianMs: median(repeated.filter(sample => sample.status === 'succeeded').map(sample => sample.wallMs)),
    ...(engine === 'codeql' && {
      indexMedianMs: median(freshSucceeded.map(sample => sample.indexMs)),
      indexMedianBytes: median(freshSucceeded.map(sample => sample.indexBytes)),
      firstQueryMedianMs: median(freshSucceeded.map(sample => sample.analyzeMs)),
    }),
  };
}

const engineFindings = Object.fromEntries(Object.keys(raw.repeated).map(engine => {
  const trial = raw.fresh.find(sample => sample.engine === engine && sample.status === 'succeeded');
  const findings = trial?.findings ?? trial?.samples?.[0]?.findings;
  return [engine, findings?.toSorted((left, right) => left.file.localeCompare(right.file, 'en') ||
    left.line - right.line || left.column - right.column || left.rule.localeCompare(right.rule, 'en'))];
}));
const result = {
  schemaVersion: 1, revision: raw.revision, environment: raw.environment, corpus: raw.corpus,
  oracleSha256: raw.oracleSha256, fixtureChecks: raw.fixtureChecks, protocol: raw.protocol,
  repositoryAgreement: raw.repositoryAgreement, failure: raw.failure,
  timings: Object.fromEntries(Object.keys(raw.repeated).map(engine => [engine, reportEngine(engine)])),
  repositoryFindings: raw.repositoryAgreement ? { shared: engineFindings.codeql } : engineFindings,
};
writeFileSync(output, `${JSON.stringify(result, null, 2)}\n`);
