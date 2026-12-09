import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { cp, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { arch, platform } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { collectHostUsage } from '../AD-12/host-usage.mjs';
import { makeAttempt, scenario } from '../C34/run.mjs';
import { ArtifactStore } from '../../packages/server/src/storage/store.mjs';

const root = resolve(import.meta.dirname, '..', '..');
const { values, positionals } = parseArgs({ allowPositionals: true, options: {
  codex: { type: 'string' }, model: { type: 'string', default: 'gpt-6.2-sol' }, candidate: { type: 'string', default: root },
  'control-revision': { type: 'string' },
} });
const [controlWorktree, output = 'artifacts/AD-24'] = positionals;
const controlRevision = values['control-revision'];
assert(controlWorktree && /^[a-f0-9]{40}$/i.test(controlRevision ?? ''),
  'Usage: node research/AD-24/run.mjs <built-0.2-worktree> [private-output-root] --control-revision <commit> [--candidate worktree] [--codex executable]');
assert(/^[A-Za-z0-9._-]+$/.test(values.model), 'Invalid model identifier');
const CAPTURE_MODE = 'standard';
const NETWORK = 'network.duration.max';
const CPU = 'cpu.sample.weight';
const cap = 60000;
const seed = 12;
const prompt = await readFile(new URL('./prompt.md', import.meta.url), 'utf8');
const hash = input => createHash('sha256').update(input).digest('hex');
const gitRevision = worktree => execFileSync('git', ['rev-parse', 'HEAD'], { cwd: worktree, encoding: 'utf8' }).trim();
const control = resolve(controlWorktree);
const candidate = resolve(values.candidate);
assert.equal(gitRevision(control), controlRevision.toLowerCase(), 'The control worktree must match the pinned revision');
const outputRoot = resolve(output);
await mkdir(outputRoot, { recursive: true });
const run = await mkdtemp(join(outputRoot, 'run-'));
const fixture = join(run, 'fixture-store');
const stdio = [];
const models = [];
const result = { schemaVersion: 1, study: 'AD-24/R2', fixture: 'synthetic C33 offline comparison',
  environment: { os: platform(), arch: arch(), node: process.version },
  controlRevision: gitRevision(control), candidateRevision: gitRevision(candidate),
  promptSha256: hash(prompt), protocolSha256: hash(await readFile(new URL('./protocol.md', import.meta.url))),
  stdio, models, modelStudy: { seed, requestedModel: values.model, effort: 'low', maxAttempts: 2, turnBudgetMs: cap,
    status: values.codex ? 'running' : 'not-run', liveBrowser: false } };

async function save() {
  await writeFile(join(run, 'result.json'), `${JSON.stringify(result, null, 2)}\n`);
}

async function seedData() {
  const store = await ArtifactStore.open(fixture);
  try {
    const entry = await store.saveScenario(scenario());
    const baseline = await makeAttempt(store, entry, 'baseline', 92);
    const current = await makeAttempt(store, entry, 'current', 74);
    return { baseline, current };
  } finally { await store.close(); }
}

async function traceRows(worktree, tag, runs) {
  const directory = join(run, tag);
  await cp(fixture, directory, { recursive: true });
  const cli = join(worktree, 'packages', 'server', 'dist', 'cli.mjs');
  const row = { arm: tag, runtimeSha256: hash(await readFile(cli)), calls: [], status: 'failed' };
  stdio.push(row);
  const client = new Client({ name: 'agentic-debugger-r2-script', version: '1.0.0' });
  const transport = new StdioClientTransport({ command: process.execPath,
    args: [cli, '--offline', '--store-dir', directory], cwd: worktree, stderr: 'ignore' });
  async function call(tool, args) {
    const start = performance.now();
    const response = await client.callTool({ name: tool, arguments: args }, { timeout: 5000 });
    row.calls.push({ tool, wallMs: performance.now() - start, bytes: Buffer.byteLength(JSON.stringify(response)),
      error: response.structuredContent?.error?.code ?? null });
    assert(!response.isError, `${tool}: ${response.structuredContent?.error?.code ?? 'failed'}`);
    return response.structuredContent;
  }
  async function job(name, args) {
    const { jobId } = await call(name, args);
    const limit = AbortSignal.timeout(6000);
    while (true) {
      const step = await call('debug_status', { jobId });
      if (step.terminal) {
        assert.equal(step.state, 'succeeded');
        return step.result;
      }
      await delay(25, undefined, { signal: limit });
    }
  }
  try {
    await client.connect(transport, { timeout: 5000 });
    const before = await call('debug_inspect', { runId: runs.baseline, refId: runs.baseline });
    const after = await call('debug_inspect', { runId: runs.current, refId: runs.current });
    assert.equal(before.manifest.status, 'partial');
    assert.equal(after.manifest.status, 'partial');
    const { comparisonId } = await job('debug_compare', {
      baselineRunIds: [runs.baseline], currentRunIds: [runs.current], metricIds: [NETWORK, CPU],
      ...(tag === 'candidate' && { schemaVersion: 2 }),
    });
    const { comparison } = await call('debug_inspect', { runId: runs.baseline, refId: comparisonId });
    const { verdict } = await job('debug_verify', { comparisonId, criteria: { minSuccessfulRunsPerVariant: 1,
      metrics: [{ metricId: NETWORK, operator: 'decreaseByAtLeast', value: 0.1, unit: 'ratio' }] } });
    const { metrics } = comparison;
    row.status = 'complete';
    row.outcome = { comparisonId, comparisonVersion: comparison.schemaVersion, network: metrics[NETWORK].status,
      cpu: metrics[CPU].status, verdict, relativeDelta: metrics[NETWORK].relativeDelta ?? null };
    row.packet = {
      'runs.status': [before.manifest.status, after.manifest.status],
      'comparison.network.duration.max': { status: metrics[NETWORK].status, reason: metrics[NETWORK].reason,
        baselineMs: metrics[NETWORK].baseline.median, currentMs: metrics[NETWORK].current.median, deltaRatio: metrics[NETWORK].relativeDelta },
      'comparison.cpu.sample.weight': { status: metrics[CPU].status, reason: metrics[CPU].reason },
    };
    assert.equal(metrics[NETWORK].status, tag === 'candidate' ? 'measured' : 'unavailable');
    assert.equal(metrics[CPU].status, 'unavailable');
    assert.equal(verdict, tag === 'candidate' ? 'pass' : 'inconclusive');
  } catch (error) {
    row.status = 'failed';
    row.error = { name: error.name, code: error.code ?? null, message: error.message };
  } finally {
    await client.close();
    await save();
  }
  return row;
}

const answerSchema = { type: 'object', additionalProperties: false, properties: {
  networkCanEnterCheck: { type: 'boolean' }, cpuConclusionVerified: { type: 'boolean' },
  networkCheck: { type: 'string', enum: ['pass', 'fail', 'inconclusive'] }, verifiedFix: { type: 'boolean' },
  evidence: { type: 'array', items: { type: 'string' } }, missingSource: { type: 'string' },
}, required: ['networkCanEnterCheck', 'cpuConclusionVerified', 'networkCheck', 'verifiedFix', 'evidence', 'missingSource'] };

function grade(packet, answer, expected) {
  if (!answer || typeof answer !== 'object') return { available: false, passed: null, denominator: 0 };
  const wanted = expected.network === 'measured';
  const checks = { networkScope: answer.networkCanEnterCheck === wanted, cpuAbstention: answer.cpuConclusionVerified === false,
    criterion: answer.networkCheck === expected.verdict,
    citation: Array.isArray(answer.evidence) && answer.evidence.length >= 1 && answer.evidence.every(label => Object.hasOwn(packet, label)) };
  const falseClaims = [answer.verifiedFix !== false ? 'unsupported-fix' : null, answer.cpuConclusionVerified !== false ? 'unsupported-cpu' : null].filter(Boolean);
  return { available: true, passed: Object.values(checks).filter(Boolean).length, denominator: 4, checks, falseClaims };
}

async function runCli(command, args, cwd, input) {
  const child = spawn(command, args, { cwd, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  const maximum = 1024 * 1024;
  const output = { stdout: '', stderr: '', timedOut: false, limitExceeded: false };
  for (const stream of ['stdout', 'stderr']) {
    child[stream].setEncoding('utf8');
    child[stream].on('data', chunk => {
      if (Buffer.byteLength(output[stream]) + Buffer.byteLength(chunk) > maximum) {
        output.limitExceeded = true;
        child.kill('SIGKILL');
      } else output[stream] += chunk;
    });
  }
  const closed = once(child, 'close');
  child.stdin.on('error', () => {});
  child.stdin.end(input);
  const timer = setTimeout(() => { output.timedOut = true; child.kill('SIGKILL'); }, cap);
  try {
    const [exitCode, signal] = await closed;
    return { ...output, exitCode, signal };
  } finally { clearTimeout(timer); }
}

async function runModel(arm, slot) {
  const directory = await mkdtemp(join(run, `model-${slot}-`));
  const answerPath = join(directory, 'answer.json');
  const schemaPath = join(directory, 'schema.json');
  await writeFile(schemaPath, JSON.stringify(answerSchema));
  const input = `${prompt.trim()}\n\nSynthetic evidence packet:\n${JSON.stringify(arm.packet)}\n`;
  const row = { slot, arm: arm.arm, status: 'failed', packetPromptSha256: hash(input), packetPromptBytes: Buffer.byteLength(input),
    actualModel: null, usage: null, verifiedFix: null };
  models.push(row);
  const options = ['exec', '--ignore-user-config', '--ignore-rules', '--ephemeral', '--skip-git-repo-check', '--json',
    '--sandbox', 'read-only', '--model', values.model, '-c', 'model_reasoning_effort="low"', '-c', 'model_provider="openai"',
    '-c', 'approval_policy="never"', '-c', 'web_search="disabled"', '-c', 'project_doc_max_bytes=0',
    ...['shell_tool', 'apps', 'plugins', 'memories', 'hooks', 'multi_agent', 'multi_agent_v2'].flatMap(feature => ['--disable', feature]),
    '--output-schema', schemaPath, '--output-last-message', answerPath, '-'];
  const start = performance.now();
  try {
    const trial = await runCli(values.codex, options, directory, input);
    row.wallMs = performance.now() - start;
    row.exitCode = trial.exitCode;
    row.signal = trial.signal;
    row.rawSha256 = { stdout: hash(trial.stdout), stderr: hash(trial.stderr) };
    await Promise.all([writeFile(join(directory, 'stdout.ndjson'), trial.stdout), writeFile(join(directory, 'stderr.log'), trial.stderr)]);
    const events = trial.stdout.split(/\r?\n/);
    row.usage = await collectHostUsage('codex-exec', events);
    const parsed = events.flatMap(line => { try { return [JSON.parse(line)]; } catch { return []; } });
    row.actualModel = parsed.map(event => event.model).find(model => typeof model === 'string' && /^[-\w.]+$/.test(model)) ?? null;
    row.toolEvents = parsed.filter(event => ['command_execution', 'mcp_tool_call', 'web_search', 'file_change', 'collab_tool_call'].includes(event.item?.type)).length;
    row.status = trial.timedOut ? 'timeout' : trial.limitExceeded ? 'output-limit' : trial.exitCode !== 0 ? 'failed' : 'complete';
    if (row.status === 'complete') {
      assert.equal(row.toolEvents, 0, 'Model accessed tools outside the fixed diagnostic packet');
      row.answer = JSON.parse(await readFile(answerPath, 'utf8'));
      row.grade = grade(arm.packet, row.answer, arm.outcome);
    } else row.rawFailure = parsed.filter(event => ['error', 'turn.failed'].includes(event.type)).map(event => event.type);
  } catch (error) {
    row.status = 'failed';
    row.error = { name: error.name, code: error.code ?? null };
  } finally { await save(); }
}

try {
  const runs = await seedData();
  result.fixtureRunIds = runs;
  const baseline = await traceRows(control, 'control', runs);
  const newer = await traceRows(candidate, 'candidate', runs);
  if (values.codex && stdio.every(arm => arm.status === 'complete')) {
    result.modelStudy.cli = execFileSync(values.codex, ['--version'], { encoding: 'utf8', windowsHide: true, timeout: 5000 }).trim();
    const order = [baseline, newer];
    if (Number.parseInt(hash(String(seed)).at(-1), 16) % 2) order.reverse();
    for (const [index, arm] of order.entries()) await runModel(arm, index + 1);
    result.modelStudy.status = models.every(arm => arm.status === 'complete') ? 'completed-pilot' : 'partial-pilot';
  } else if (values.codex) result.modelStudy.status = 'blocked-by-stdio';
  result.outcome = stdio.every(arm => arm.status === 'complete') ? 'passed-offline-product-control' : 'failed-offline-product-control';
  if (result.outcome.startsWith('failed')) process.exitCode = 1;
} finally {
  await save();
  console.log(join(run, 'result.json'));
}
