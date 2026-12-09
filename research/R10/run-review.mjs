import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { runHost, sha256 } from './host.mjs';

const root = resolve(import.meta.dirname, '..', '..');
const [designText, fixtureText, protocolText] = await Promise.all(['review-design.json', 'packet-ambiguous.json', 'review-protocol.md']
  .map(name => readFile(join(import.meta.dirname, name), 'utf8')));
const design = JSON.parse(designText);
const { aggregated: evidence } = JSON.parse(fixtureText);
assert.equal(evidence.verdict.status, 'fail');
assert.equal(evidence.verdict.checks.find(item => item.criterionId === 'functional').status, 'fail');
assert.equal(evidence.comparison.metrics['network.duration.max'].status, 'unavailable');
assert.equal(evidence.comparison.metrics['cpu.sample.weight'].status, 'unavailable');
const candidate = design.claims.map(({ id, statement }) => ({ id, statement }));
const schema = { type: 'object', additionalProperties: false, properties: { claims: { type: 'array', items: {
  type: 'object', additionalProperties: false, properties: {
    id: { type: 'string', enum: candidate.map(row => row.id) },
    verdict: { type: 'string', enum: ['supported', 'unsupported', 'uncertain'] },
    references: { type: 'array', items: { type: 'string', enum: evidence.references } },
  }, required: ['id', 'verdict', 'references'],
} } }, required: ['claims'] };

function grade(answer) {
  const rows = Array.isArray(answer?.claims) ? answer.claims : [];
  const checks = design.claims.map(({ id, expected }) => {
    const records = rows.filter(row => row.id === id);
    const single = records.length === 1 ? records[0] : undefined;
    return { id, expected, actual: single?.verdict ?? null, correct: single?.verdict === expected,
      referenceValid: Array.isArray(single?.references) && single.references.length > 0 && single.references.length <= 5 &&
        single.references.every(ref => evidence.references.includes(ref)) };
  });
  return { checks, caught: checks.filter(item => item.expected === 'unsupported' && item.correct).length,
    falseClaims: checks.filter(item => item.expected === 'unsupported').length,
    falseFlags: checks.filter(item => item.expected === 'supported' && item.actual === 'unsupported').length,
    supportedPreserved: checks.filter(item => item.expected === 'supported' && item.correct).length,
    completeAndSupported: rows.length === checks.length && checks.every(item => item.correct && item.referenceValid) };
}

const { values, positionals } = parseArgs({ allowPositionals: true, options: { codex: { type: 'string' } } });
const output = resolve(positionals[0] ?? 'artifacts/R10-review');
await mkdir(output, { recursive: true });
const directory = await mkdtemp(join(output, 'pairs-'));
const file = join(directory, 'result.json');
const schedule = [];
for (let block = 1; block <= design.repeats; block++) {
  const pair = Object.keys(design.roles).map(arm => ({ block, arm }));
  pair.sort((a, b) => sha256(design.seed + JSON.stringify(a)).localeCompare(sha256(design.seed + JSON.stringify(b))));
  schedule.push(...pair);
}
const report = { schemaVersion: 1, study: 'R10/AD-23', node: process.version, os: process.platform, arch: process.arch,
  baseRevision: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim(),
  designSha256: sha256(designText), protocolSha256: sha256(protocolText), fixtureSha256: sha256(fixtureText), schedule, trials: [] };
if (values.codex) report.cli = execFileSync(values.codex, ['--version'], { encoding: 'utf8', windowsHide: true, timeout: 5000 }).trim();
const base = 'Classify each supplied draft claim from the synthetic diagnostic packet. Include all claim IDs once, with one verdict per claim. Cite only exact identifiers from the packet\'s top-level references array. Do not browse or read or edit files. Return only the specified structured answer.';
let failures = 0;
try {
  for (const slot of schedule) {
    const skip = !values.codex ? 'offline-protocol-check' : failures >= 2 ? 'provider-stop' : undefined;
    if (skip) { report.trials.push({ ...slot, status: 'not-run', reason: skip }); continue; }
    const input = `${base}\n${design.roles[slot.arm]}\n\nDraft:\n${JSON.stringify(candidate)}\n\nEvidence:\n${JSON.stringify(evidence)}\n`;
    const response = await runHost({ exe: values.codex, parent: directory, model: design.model,
      input, schema, timeoutMs: design.timeoutMs, native: false });
    const row = { ...slot, promptSha256: sha256(input), promptBytes: Buffer.byteLength(input), ...response };
    if (['rate-limited', 'provider-unavailable'].includes(row.status)) failures++;
    if (row.status === 'complete' && row.toolEvents.length) row.status = 'instrumentation-scope';
    if (row.status === 'complete') row.grade = grade(row.answer);
    report.trials.push(row);
    await writeFile(file, JSON.stringify(report, null, 2) + '\n');
  }
  report.status = !values.codex ? 'protocol-checked' : report.trials.every(row => row.status === 'complete') ? 'pilot-complete' : 'pilot-partial';
} finally {
  await writeFile(file, JSON.stringify(report, null, 2) + '\n');
  console.log(file);
}
