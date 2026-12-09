import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { collectHostUsage } from '../AD-12/host-usage.mjs';
import { grade, prepare, prompt, route, serverEvidence } from './model-pilot.mjs';

const execute = promisify(execFile);
const [executable, output, mode, ...models] = process.argv.slice(2);
assert.ok(executable && output && ['smoke', 'pilot'].includes(mode) && models.length
  && new Set(models).size === models.length && models.every(model => /^[\w.-]+\/[\w./-]+$/.test(model)),
'Usage: node opencode-pilot.mjs <OpenCode binary> <private output> <smoke|pilot> <provider/model> [...]');
const cases = [
  { currentMs: 97, acceptance: 'fail' },
  { currentMs: 92, acceptance: 'inconclusive' },
  { currentMs: 95, acceptance: 'inconclusive' },
];
const root = resolve(output);
await mkdir(root, { recursive: true });
const out = await mkdtemp(join(root, 'run-'));
const host = await mkdtemp(join(tmpdir(), 'ad04-opencode-'));
const version = (await execute(executable, ['--version'], { timeout: 5000 })).stdout.trim();
const maxSteps = 16;
const result = { version, mode, workload: 'synthetic saved C34 verification', maxSecondsPerTrial: 60, maxSteps, trials: [] };
const report = join(out, 'result.json');
const save = () => writeFile(report, JSON.stringify(result, null, 2) + '\n');

function parseEvents(stdout) {
  return stdout.split(/\r?\n/).flatMap(line => {
    try { return [JSON.parse(line)]; } catch { return []; }
  });
}

function answerFrom(events) {
  const text = events.flatMap(event => {
    if (typeof event.part?.text === 'string') return [event.part.text];
    if (event.type === 'text' && typeof event.text === 'string') return [event.text];
    return [];
  }).join('');
  const value = text.match(/\{[\s\S]*"networkArtifactIds"[\s\S]*\}/)?.[0];
  try { return JSON.parse(value); } catch { return null; }
}

async function trial(model, arm, pair, scenario) {
  const workspace = await mkdtemp(join(host, 'trial-'));
  const fixture = await prepare(await mkdtemp(join(out, arm + '-')), scenario.currentMs);
  const config = route(arm, fixture);
  await writeFile(join(workspace, 'opencode.json'), JSON.stringify({
    agents: { benchmark: { mode: 'primary', steps: maxSteps } },
    mcp: { servers: { bench: { type: 'local', command: [process.execPath, ...config.args], protocol: 'legacy', codemode: false } } },
    permissions: [{ action: '*', resource: '*', effect: 'deny' },
      ...config.tools.map(name => ({ action: 'bench_' + name, resource: '*', effect: 'allow' }))],
  }));
  const instructions = prompt(arm, fixture.input).replace(/(?<![\w])(debug_compare|debug_status|debug_verify|debug_inspect|run_registered_verification)(?![\w])/g,
    name => 'bench_' + name) + '\nReturn only one JSON object with keys acceptance, longTask, networkRelativeDelta, verificationId, networkArtifactIds.';
  const run = { model, arm, pair, fixtureHash: fixture.criteriaHash };
  // OpenCode stores the dedicated DeepSeek integration in its local database.
  const env = model.startsWith('deepseek/') ? process.env : { ...process.env, OPENCODE_DB: ':memory:' };
  result.trials.push(run);
  await save();
  const time = performance.now();
  let stdout = '';
  try {
    const request = execute(executable, ['run', '--standalone', '--archived', '--format', 'json', '--model', model, '--agent', 'benchmark', instructions], {
      cwd: workspace, timeout: 60_000, maxBuffer: 1024 * 1024, windowsHide: true,
      env,
    });
    request.child.stdin.end();
    ({ stdout } = await request);
  } catch (error) {
    stdout = error.stdout ?? '';
    const stderr = error.stderr ?? '';
    run.hostError = { code: error.code ?? null, signal: error.signal ?? null, killed: Boolean(error.killed), stderrBytes: Buffer.byteLength(stderr),
      auth: /unauthorized|authentication failed|\b401\b/i.test(stderr), mcp: /(?:mcp|tool).*(?:unavailable|connection failed)/i.test(stderr) };
  }
  run.wallMs = performance.now() - time;
  const events = parseEvents(stdout);
  const answer = answerFrom(events);
  run.eventTypes = [...new Set(events.map(event => event.type).filter(type => typeof type === 'string'))];
  run.errors = events.filter(event => event.type === 'error').map(event => {
    const error = event.error ?? event.part?.error;
    const data = error?.data;
    const message = [event.message, error, error?.message, data?.message].filter(value => typeof value === 'string').join(' ');
    return {
      name: /^[A-Za-z][A-Za-z0-9]{0,40}$/.test(error?.name) ? error.name : null,
      status: [data?.statusCode, error?.statusCode, error?.status, event.statusCode]
        .find(value => Number.isInteger(value) && value >= 100 && value <= 599) ?? null,
      model: /model.+(?:unavailable|unsupported|not found)/i.test(message),
      connection: /fetch|connect|ECONN|timed? out/i.test(message),
      invalidRequest: /invalid|bad request|validation/i.test(message),
      errorKeys: Object.keys(error ?? {}).filter(key => /^[A-Za-z][A-Za-z0-9]{0,25}$/.test(key)),
    };
  });
  run.toolEvents = events.filter(event => event.type === 'tool_use').map(event => ({ tool: event.part?.tool, status: event.part?.state?.status }));
  run.usage = await collectHostUsage('opencode', events.map(event => JSON.stringify(event)));
  run.audit = await serverEvidence(fixture, answer?.verificationId);
  const calls = run.toolEvents.filter(event => event.tool?.startsWith('bench_')).map(event => ({
    tool: event.tool.slice('bench_'.length), completed: event.status === 'completed',
  }));
  run.grade = await grade(answer, fixture, arm, calls, run.audit,
    { acceptance: scenario.acceptance, network: (scenario.currentMs - 100) / 100 });
  if (!run.grade.passed) run.answerShape = answer && Object.keys(answer);
  await save();
  console.log(JSON.stringify({ model, arm, pair, grade: run.grade.passed, audit: run.audit.savedChain,
    usage: run.usage, hostError: run.hostError, eventTypes: run.eventTypes, errors: run.errors }));
  return run;
}

try {
  const ready = [];
  for (const model of models) {
    const smoke = await trial(model, 'script-first', 0, cases[0]);
    if (smoke.grade.passed) ready.push(model);
  }
  if (mode === 'pilot') {
    for (const [index, scenario] of cases.entries()) {
      for (const [modelIndex, model] of ready.entries()) {
        const order = (index + modelIndex) % 2 ? ['script-first', 'text-only'] : ['text-only', 'script-first'];
        for (const arm of order) await trial(model, arm, index + 1, scenario);
      }
    }
  }
} finally {
  await save();
  console.log(report);
}
