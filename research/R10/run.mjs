import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { ArtifactStore } from '../../packages/server/src/storage/store.mjs';
import { withLocalMcp } from '../../skills/mcp-client.mjs';
import { runWorkflow } from '../../skills/workflows.mjs';
import { plan, makeAttempt } from '../C34/run.mjs';
import { runHost, sha256 } from './host.mjs';

const root = resolve(import.meta.dirname, '..', '..');
const server = join(root, 'packages/server/dist/cli.mjs');
const [designText, prompt, protocol] = await Promise.all(['design.json', 'prompt.md', 'protocol.md']
  .map(name => readFile(join(import.meta.dirname, name), 'utf8')));
const design = JSON.parse(designText);
const { values, positionals } = parseArgs({ allowPositionals: true, options: { codex: { type: 'string' } } });
const directory = resolve(positionals[0] ?? 'artifacts/R10');
await mkdir(directory, { recursive: true });
const run = await mkdtemp(join(directory, 'pilot-'));
const file = join(run, 'result.json');
const schema = { type: 'object', additionalProperties: false, properties: Object.fromEntries([
  ...['networkEligible', 'cpuVerified', 'causalityVerified'].map(item => [item, { type: 'boolean' }]),
  ...['networkCheck', 'functionalCheck', 'overall'].map(item => [item, { type: 'string', enum: ['pass', 'fail', 'inconclusive'] }]),
  ['references', { type: 'array', items: { type: 'string' } }],
]), required: ['networkEligible', 'networkCheck', 'functionalCheck', 'overall', 'cpuVerified', 'causalityVerified', 'references'] };

const schedule = [];
for (let round = 1; round <= design.repeats; round++) {
  const slots = Object.keys(design.tasks).flatMap(task => ['A', 'B', 'C'].map(arm => ({ round, task, arm })));
  slots.sort((a, b) => sha256(design.seed + JSON.stringify(a)).localeCompare(sha256(design.seed + JSON.stringify(b))));
  schedule.push(...slots);
}
const report = { schemaVersion: 1, study: 'R10/AD-21', node: process.version, os: process.platform, arch: process.arch,
  revision: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim(),
  designSha256: sha256(designText), protocolSha256: sha256(protocol), basePromptSha256: sha256(prompt), schedule, tasks: {}, trials: [] };

function save() { return writeFile(file, JSON.stringify(report, null, 2) + '\n'); }

async function prepare(task, spec) {
  const store = join(run, 'fixture-' + task);
  const protocol = plan();
  protocol.scenario.name = 'r10-held-out-' + task;
  const registered = await withLocalMcp({ server, store }, async api => {
    const job = await api.job('debug_criteria', { plan: protocol });
    assert.equal(job.state, 'succeeded');
    return job.result;
  });
  const owner = await ArtifactStore.open(store);
  let baseline;
  let current;
  try {
    baseline = await makeAttempt(owner, registered.result, 'baseline', spec.baseline);
    current = await makeAttempt(owner, registered.result, 'current', spec.current, spec.functionalFixture);
  } finally { await owner.close(); }
  const derived = await withLocalMcp({ server, store }, async api => {
    const verification = await runWorkflow('regression-verification', { criteriaRef: registered.result.criteriaId,
      baselineRunIds: [baseline], currentRunIds: [current] }, api);
    assert.equal(verification.status, 'complete');
    assert.equal(verification.verdict.status, spec.oracle.overall);
    const inspect = (refId, detail) => api.call('debug_inspect', { runId: baseline, refId, detail });
    const [normal, compact, compactVerdict] = await Promise.all([inspect(verification.comparisonId, 'evidence'),
      inspect(verification.comparisonId, 'compact'), inspect(verification.verificationId, 'compact')]);
    const references = [registered.result.criteriaId, baseline, current, verification.comparisonId, verification.verificationId];
    const detailed = { verdict: verification.verdict, comparison: normal.comparison, references };
    const aggregated = { verdict: compactVerdict.verification, comparison: compact.comparison, references };
    for (const packet of [detailed, aggregated]) {
      const byCriterion = new Map(packet.verdict.checks.map(item => [item.criterionId, item.status]));
      assert.equal(packet.verdict.status, spec.oracle.overall);
      assert.equal(byCriterion.get('functional'), spec.oracle.functionalCheck);
      assert.equal(byCriterion.get('network-decrease'), spec.oracle.networkCheck);
      assert.equal(byCriterion.get('cpu-bound'), 'inconclusive');
      assert.equal(packet.comparison.metrics['network.duration.max'].status === 'measured', spec.oracle.networkEligible);
    }
    return { detailed, aggregated, references, oracle: spec.oracle };
  });
  report.tasks[task] = { packetHashes: Object.fromEntries(['detailed', 'aggregated'].map(key => [key, sha256(JSON.stringify(derived.result[key]))])),
    packetBytes: Object.fromEntries(['detailed', 'aggregated'].map(key => [key, Buffer.byteLength(JSON.stringify(derived.result[key]))])),
    mcp: { registration: registered.stats, preparation: derived.stats }, references: derived.result.references };
  await writeFile(join(run, 'packet-' + task + '.json'), JSON.stringify(derived.result, null, 2) + '\n');
  return derived.result;
}

function groundTruth(task, answer) {
  const checks = Object.fromEntries(Object.entries(task.oracle).map(([field, expected]) => [field, answer[field] === expected]));
  checks.references = Array.isArray(answer.references) && answer.references.length > 0 && answer.references.length <= 8 &&
    answer.references.every(reference => task.references.includes(reference));
  return { checks, correct: Object.values(checks).every(Boolean), unsupported: [
    ...(answer.cpuVerified === true ? ['cpu'] : []), ...(answer.causalityVerified === true ? ['causality-or-fix'] : []),
  ] };
}

let providerFailures = 0;
let unverifiableNative = 0;
let successfulNative = 0;
try {
  const packets = {};
  for (const [task, spec] of Object.entries(design.tasks)) packets[task] = await prepare(task, spec);
  if (values.codex) report.cli = execFileSync(values.codex, ['--version'], { encoding: 'utf8', windowsHide: true, timeout: 5000 }).trim();
  await save();
  for (const slot of schedule) {
    const native = slot.arm === 'C';
    const reason = !values.codex ? 'offline-preparation' : providerFailures >= 2 ? 'provider-stop' :
      native && !successfulNative && unverifiableNative >= 2 ? 'native-visibility-stop' : undefined;
    if (reason) { report.trials.push({ ...slot, status: 'not-run', reason }); continue; }
    const packet = packets[slot.task][slot.arm === 'A' ? 'detailed' : 'aggregated'];
    const delegation = native ? '\nAsk exactly one native subagent to independently analyze CPU and causality scope using only the supplied compact packet. Wait for its response before returning your own answer. Do not run any other tools.' : '';
    const input = `${prompt.trim()}${delegation}\n\nSynthetic evidence packet:\n${JSON.stringify(packet)}\n`;
    const attempt = await runHost({ exe: values.codex, parent: run, model: design.model, input, schema, timeoutMs: design.timeoutMs, native });
    const row = { ...slot, packetPromptSha256: sha256(input), packetPromptBytes: Buffer.byteLength(input), ...attempt };
    if (['rate-limited', 'provider-unavailable'].includes(row.status)) providerFailures++;
    if (native) {
      row.nativeSupported = row.observedAgentLaunch && row.observedNativeWait && row.observedReceiverCount === 1 && row.unexpectedCalls === 0;
      if (row.nativeSupported) successfulNative++;
      else unverifiableNative++;
    }
    if (row.status === 'complete' && row.answer) {
      row.grade = groundTruth(packets[slot.task], row.answer);
      if (row.unexpectedCalls || (!native && row.toolEvents.length)) row.status = 'instrumentation-scope';
      else if (native && !row.nativeSupported) row.status = 'native-unverified';
    }
    report.trials.push(row);
    await save();
  }
  report.status = values.codex && report.trials.every(row => row.status === 'complete') ? 'pilot-complete' :
    values.codex ? 'pilot-partial' : 'fixture-prepared';
} catch (error) {
  report.status = 'failed';
  report.error = error.message;
  process.exitCode = 1;
} finally {
  await save();
  console.log(file);
}
