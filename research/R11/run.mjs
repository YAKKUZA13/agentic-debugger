import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { withLocalMcp } from '../../skills/mcp-client.mjs';
import { ArtifactStore } from '../../packages/server/src/storage/store.mjs';
import { makeAttempt, plan } from '../C34/run.mjs';

const [chrome, output = 'artifacts/R11'] = process.argv.slice(2);
assert(chrome, 'Usage: node research/R11/run.mjs <trusted-chrome> [private-output-root]');
const root = resolve(import.meta.dirname, '..', '..');
const fixture = await readFile(new URL('../AD-16/fixture.html', import.meta.url));
const out = resolve(output);
await mkdir(out, { recursive: true });
const directory = await mkdtemp(join(out, 'run-'));
const storeDir = join(directory, 'store');
const serverPath = join(root, 'packages/server/dist/cli.mjs');
const resultPath = join(directory, 'result.json');
const execute = promisify(execFile);
const hash = input => createHash('sha256').update(input).digest('hex');
const scripts = ['skills/run.mjs', 'skills/workflows.mjs', 'skills/mcp-client.mjs', 'research/R11/run.mjs'];
const fingerprints = async () => Object.fromEntries(await Promise.all(scripts.map(async path => [path, hash(await readFile(join(root, path)))])));
const sourceHashes = await fingerprints();
const outcome = { schemaVersion: 1, method: 'deterministic script and direct tool-only equivalence on fixed inputs',
  baseRevision: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim(),
  environment: { os: process.platform, arch: process.arch, node: process.version }, sourceHashes, fixtureSha256: hash(fixture),
  comparisons: [], actualModelUsage: null, modelComparison: 'not-run' };
const options = { server: serverPath, store: storeDir, chrome };
const site = createServer(async (request, response) => {
  if (request.url === '/oracle' && request.method === 'POST') {
    let bytes = 0;
    for await (const chunk of request) {
      bytes += chunk.length;
      if (bytes > 4096) { response.writeHead(413).end(); return; }
    }
    response.writeHead(204).end();
  } else if (request.url?.startsWith('/?case=')) {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }).end(fixture);
  } else response.writeHead(404).end();
});

function scenario(url, name, button, visible) {
  return { schemaVersion: 1, name, startUrl: url, measurement: { maxCaptureMs: 12000, settleMs: 80 }, steps: [
    { id: 'perform', action: 'click', locator: { css: button } },
    { id: 'ready', action: 'waitFor', condition: { kind: 'textVisible', text: visible } },
  ], assertions: [{ id: 'visible', kind: 'textVisible', text: visible }, { id: 'error-free', kind: 'noPageErrors' }] };
}

async function script(workflow, input, readOnly) {
  const file = join(directory, `${workflow}-${readOnly ? 'readonly' : 'active'}.json`);
  await writeFile(file, JSON.stringify(input));
  const { stdout } = await execute(process.execPath, [join(root, 'skills/run.mjs'), workflow, '--input', file,
    '--store', storeDir, '--server', serverPath, '--chrome', resolve(chrome), ...(readOnly ? ['--read-only'] : [])],
  { cwd: root, timeout: 240000, maxBuffer: 256 * 1024, windowsHide: true }).catch(error => ({ stdout: error.stdout, failed: true }));
  const { transport, ...value } = JSON.parse(stdout);
  assert.equal(value.status, 'complete', JSON.stringify(value));
  return { value, transport };
}

async function direct(workflow, input, readOnly) {
  const { result, stats } = await withLocalMcp({ ...options, readOnly }, async api => {
    if (workflow === 'cpu-hot-path') {
      const { runId } = input;
      const result = await api.call('debug_query', { runId, queryId: 'cpu.topFunctions', parameters: { topK: 10 }, limit: 10 });
      return { status: result.coverageStatus === 'complete' ? 'complete' : 'partial', runId, result };
    }
    if (workflow === 'allocation-pressure' || workflow === 'memory-three-snapshots') {
      const { artifactId } = input;
      const result = await api.call('debug_memory', { mode: 'read', artifactId });
      const response = { status: result.status === 'complete' ? 'complete' : 'partial', artifactId, result };
      if (workflow === 'memory-three-snapshots' && response.status === 'complete') {
        response.comparisons = [];
        for (const [before, after] of [['S0', 'S1'], ['S1', 'S2'], ['S0', 'S2']]) {
          response.comparisons.push(await api.call('debug_memory', { mode: 'compare', baseline: { artifactId, stage: before },
            current: { artifactId, stage: after }, limit: 5, matchClass: input.matchClass }));
        }
      }
      return response;
    }
    const compared = await api.job('debug_compare', input);
    assert.equal(compared.state, 'succeeded');
    const { comparisonId } = compared.result;
    const verified = await api.job('debug_verify', { criteriaRef: input.criteriaRef, comparisonId });
    assert.equal(verified.state, 'succeeded');
    const { verificationId } = verified.result;
    const { verification: verdict } = await api.call('debug_inspect', { runId: input.baselineRunIds[0], refId: verificationId, detail: 'evidence' });
    return { status: 'complete', criteriaRef: input.criteriaRef, comparisonId, verificationId, verdict };
  });
  return { value: { workflow, ...result }, transport: stats };
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
  return value;
}
const digest = value => hash(JSON.stringify(canonical(value)));

async function compare(workflow, stored, readOnly = true, live) {
  const row = { workflow, stored, ...(live && { liveReceipt: { capture: live.value.capture, cleanup: live.value.cleanup, transport: live.transport } }) };
  outcome.comparisons.push(row);
  try {
    const first = await script(workflow, stored, readOnly);
    const second = await script(workflow, stored, readOnly);
    const toolOnly = await direct(workflow, stored, readOnly);
    row.script = { first: { digest: digest(first.value), transport: first.transport }, second: { digest: digest(second.value), transport: second.transport } };
    row.toolOnly = { digest: digest(toolOnly.value), transport: toolOnly.transport };
    row.equal = row.script.first.digest === row.script.second.digest && row.script.first.digest === row.toolOnly.digest;
    row.output = first.value;
    assert(row.equal, `${workflow} produced different evidence`);
  } catch (error) { row.error = { name: error.name, code: error.code, message: error.message }; }
  finally { await writeFile(resultPath, `${JSON.stringify(outcome, null, 2)}\n`); }
}

try {
  await new Promise((ready, fail) => { site.once('error', fail); site.listen(0, '127.0.0.1', ready); });
  const origin = `http://127.0.0.1:${site.address().port}`;
  const transient = `${origin}/?case=transient`;
  const cpu = await script('cpu-hot-path', { url: transient, scenario: scenario(transient, 'R11 CPU fixture', '#churn', 'Allocation done') }, false);
  assert(cpu.value.result.rows.length > 0);
  await compare('cpu-hot-path', { runId: cpu.value.runId }, true, cpu);
  const allocation = await script('allocation-pressure', { url: transient,
    scenario: scenario(transient, 'R11 allocation fixture', '#churn', 'Allocation done'), inclusion: 'minor-and-major' }, false);
  assert(allocation.value.result.stages[0].sampling.samples > 0);
  await compare('allocation-pressure', { artifactId: allocation.value.artifactId }, true, allocation);
  const listener = `${origin}/?case=listener`;
  const snapshots = await script('memory-three-snapshots', { url: listener,
    load: scenario(listener, 'R11 open', '#open', 'Opened'), cleanup: scenario(listener, 'R11 close', '#close', 'Closed'),
    repeats: 4, gc: 'explicit-before-each', matchClass: 'ListenerPayload' }, false);
  assert(snapshots.value.comparisons.every(item => item.comparison === 'same-namespace'));
  await compare('memory-three-snapshots', { artifactId: snapshots.value.artifactId, matchClass: 'ListenerPayload' }, true, snapshots);
  const registered = (await withLocalMcp(options, api => api.job('debug_criteria', { plan: plan() }))).result.result;
  const owned = await ArtifactStore.open(storeDir);
  let baseline, current;
  try {
    baseline = await makeAttempt(owned, registered, 'baseline', 100);
    current = await makeAttempt(owned, registered, 'current', 98);
  } finally { await owned.close(); }
  await compare('regression-verification', { baselineRunIds: [baseline], currentRunIds: [current], criteriaRef: registered.criteriaId }, false);
  assert.equal(outcome.comparisons.at(-1).output?.verdict?.status, 'fail');
  assert(outcome.comparisons.length === 4 && outcome.comparisons.every(row => row.equal));
  outcome.status = 'pass';
} catch (error) {
  outcome.status = 'failed';
  outcome.error = { name: error.name, code: error.code, message: error.message };
  process.exitCode = 1;
} finally {
  await new Promise(ready => site.close(ready));
  outcome.sourceStable = JSON.stringify(sourceHashes) === JSON.stringify(await fingerprints());
  await writeFile(resultPath, `${JSON.stringify(outcome, null, 2)}\n`);
  console.log(JSON.stringify({ resultFile: resultPath, status: outcome.status,
    comparisons: outcome.comparisons.map(row => ({ workflow: row.workflow, equal: row.equal, error: row.error })), error: outcome.error }));
}
