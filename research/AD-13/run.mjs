import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { arch, platform } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { armSchedule } from '../../packages/server/src/storage/campaign.mjs';

const root = resolve(import.meta.dirname, '..', '..');
const [chromePath, perfettoPath, output = 'artifacts/AD-13'] = process.argv.slice(2);
assert(chromePath && perfettoPath, 'Usage: node research/AD-13/run.mjs <trusted-chrome> <trusted-perfetto> [private-output-root]');
const out = resolve(output);
await mkdir(out, { recursive: true });
const directory = await mkdtemp(join(out, 'run-'));
const storeDir = join(directory, 'owned-store');
const result = { schemaVersion: 1, environment: { os: platform(), arch: arch(), node: process.version },
  attempts: [], measuredBrowserPhase: 'functional acceptance only' };
const revision = { baseline: 'controlled-base', current: 'controlled-current' };
let ready = false;
let visits = 0;
let clicks = 0;
const site = createServer((request, response) => {
  if (request.url === '/applied' && request.method === 'POST') { clicks++; response.writeHead(204).end(); return; }
  if (request.url !== '/') { response.writeHead(404).end(); return; }
  visits++;
  response.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store' }).end(`<!doctype html>
<title>Controlled readiness fixture</title>
<button id="act">Run known action</button><output id="result">Waiting</output>${ready ? '<p id="ready">Ready</p>' : ''}
<script>document.querySelector('#act').onclick=async () => {
  await fetch('/applied', { method: 'POST' });
  document.querySelector('#result').textContent = 'Done';
};</script>`);
});

async function save() {
  await writeFile(join(directory, 'result.json'), `${JSON.stringify(result, null, 2)}\n`);
}

async function connect() {
  const client = new Client({ name: 'agentic-debugger-c29', version: '1.0.0' });
  const transport = new StdioClientTransport({ command: process.execPath,
    args: [join(root, 'packages', 'server', 'dist', 'cli.mjs'), '--offline', '--store-dir', storeDir,
      '--chrome-path', resolve(chromePath), '--perfetto-path', resolve(perfettoPath)], cwd: root, stderr: 'ignore' });
  try { await client.connect(transport, { timeout: 5000 }); }
  catch (error) { await client.close(); throw error; }
  return { client, transport };
}

let connection;
let sessionId;
let researchId;
let journalRevision;
let url;

async function tool(name, args) {
  const value = await connection.client.callTool({ name, arguments: args }, { timeout: 5000 });
  assert(!value.isError, `${name}: ${value.structuredContent?.error?.code ?? 'MCP error'}`);
  return value.structuredContent;
}

async function job(name, args) {
  const { jobId } = await tool(name, args);
  const timeout = AbortSignal.timeout(90000);
  while (true) {
    const state = await tool('debug_status', { jobId });
    if (state.terminal) return state;
    await delay(50, undefined, { signal: timeout });
  }
}

async function selectArm(arm) {
  if (sessionId) assert.equal((await job('debug_close', { sessionId })).state, 'succeeded');
  const attached = await job('debug_connect', { url, revision: revision[arm] });
  assert.equal(attached.state, 'succeeded', JSON.stringify(attached));
  sessionId = attached.result.sessionId;
}

async function campaign(action, expected = 'succeeded') {
  const state = await job('debug_campaign', { ...action, ...(sessionId && { sessionId }), researchId, expectedRevision: journalRevision });
  const before = journalRevision;
  journalRevision = state.result?.checkpointRevision ?? journalRevision;
  result.attempts.push({ action, state, beforeRevision: before, afterRevision: journalRevision, visits, clicks });
  await save();
  assert.equal(state.state, expected, JSON.stringify(state));
  return state;
}

async function current() {
  const { summary } = await tool('debug_research', { operation: 'read', researchId });
  return summary;
}

try {
  await new Promise((done, fail) => { site.once('error', fail); site.listen(0, '127.0.0.1', done); });
  url = `http://127.0.0.1:${site.address().port}/`;
  connection = await connect();
  result.capabilities = await tool('debug_capabilities', {});
  const criteria = await job('debug_criteria', { plan: { scenario: { schemaVersion: 1, name: 'c29-controlled-readiness', startUrl: url,
    steps: [{ id: 'ready', action: 'waitFor', condition: { kind: 'visible', locator: { css: '#ready' } }, timeoutMs: 350 },
      { id: 'click', action: 'click', locator: { css: '#act' } },
      { id: 'done', action: 'waitFor', condition: { kind: 'textVisible', text: 'Done' } }],
    assertions: [{ id: 'no-errors', kind: 'noPageErrors' }], measurement: { warmupRuns: 1, settleMs: 150 } },
  arms: revision, captureProfile: 'standard', samplePlan: { attemptsPerArm: 1, minSuccessfulRunsPerVariant: 1 },
  metrics: [{ criterionId: 'network-duration', metricId: 'network.duration.max', definitionVersion: '1', operator: 'decreaseByAtLeast', value: 0.05, unit: 'ratio' }] } });
  assert.equal(criteria.state, 'succeeded');
  const created = await tool('debug_research', { operation: 'create', goal: 'Recover a controlled readiness failure' });
  researchId = created.researchId;
  const registered = await tool('debug_research', { operation: 'registerExperiment', researchId, expectedRevision: created.revision,
    criteriaId: criteria.result.criteriaId, maxWallMs: 180000 });
  journalRevision = registered.revision;
  const seed = [0, 1, 2, 3, 4, 5].find(candidate => armSchedule(candidate, 1)[0] === 'baseline');
  assert(seed !== undefined);
  await campaign({ operation: 'plan', seed, maxWorkUnits: 8, readinessStepId: 'ready' });
  await selectArm('baseline');
  await campaign({ operation: 'preflight', arm: 'baseline' });
  assert.equal((await current()).campaign.lastAction.reason, 'TIMEOUT');
  const blockedVisits = visits;
  const unapproved = await campaign({ operation: 'preflight', arm: 'baseline' }, 'failed');
  assert.equal(unapproved.error.code, 'CIRCUIT_OPEN');
  assert.equal(visits, blockedVisits);
  await campaign({ operation: 'preflight', arm: 'baseline', remediationId: 'initial-retry' });
  const open = await current();
  assert.equal(open.campaign.failureStreak, 2);
  assert.equal(open.campaign.circuitOpen, true);
  const blocked = await campaign({ operation: 'step' }, 'failed');
  assert.equal(blocked.error.code, 'CIRCUIT_OPEN');
  assert.equal(clicks, 0);

  // Close the owned browser before killing the MCP server so its browser children are not orphaned.
  assert.equal((await job('debug_close', { sessionId })).state, 'succeeded');
  sessionId = undefined;
  const closed = new Promise(done => { connection.client.onclose = done; });
  assert(process.kill(connection.transport.pid, 'SIGKILL'));
  const deadline = AbortSignal.timeout(6000);
  await Promise.race([closed, new Promise((_, reject) => deadline.addEventListener('abort', () => reject(deadline.reason), { once: true }))]);
  connection = await connect();
  const afterDeath = await current();
  assert.equal(afterDeath.campaign.circuitOpen, true);
  assert.equal(afterDeath.campaign.consumedUnits, 2);
  assert.equal(afterDeath.experiment.criteriaHash, criteria.result.criteriaHash);

  ready = true;
  await selectArm('baseline');
  await campaign({ operation: 'preflight', arm: 'baseline', remediationId: 'fixture-ready-restored' });
  assert.equal((await current()).campaign.circuitOpen, true);
  await selectArm('current');
  await campaign({ operation: 'preflight', arm: 'current', remediationId: 'fixture-ready-restored' });
  assert.equal((await current()).campaign.circuitOpen, false);

  await selectArm('baseline');
  const baseline = await campaign({ operation: 'step' });
  assert.equal(baseline.result.campaignStatus, 'recorded');
  await selectArm('current');
  const final = await campaign({ operation: 'step' });
  assert.equal(final.result.campaignStatus, 'complete');
  assert.equal(clicks, 4);
  result.recovery = { before: open.campaign, afterRestart: afterDeath.campaign, final: (await current()).campaign };
  assert.equal(result.recovery.final.consumedUnits, 8);
  assert.equal(result.recovery.final.completedSteps, 2);
  result.criteriaId = criteria.result.criteriaId;
  result.outcome = 'passed';
} catch (error) {
  result.outcome = 'failed';
  result.error = { name: error.name, code: error.code ?? null, message: error.message };
  process.exitCode = 1;
} finally {
  if (sessionId) await job('debug_close', { sessionId }).catch(() => {});
  await connection?.client.close();
  if (site.listening) await new Promise(done => site.close(done));
  await save();
  console.log(join(directory, 'result.json'));
}
