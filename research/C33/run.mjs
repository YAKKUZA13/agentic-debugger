import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

const root = resolve(import.meta.dirname, '..', '..');
const [chromePath, outputRoot = 'artifacts/C33'] = process.argv.slice(2);
assert(chromePath, 'Usage: node research/C33/run.mjs <trusted-local-chrome> [private-output-root]');
const output = resolve(outputRoot);
await mkdir(output, { recursive: true });
const folder = await mkdtemp(join(output, 'run-'));
const manifest = {
  schemaVersion: 1, caseId: 'C33', node: process.version, os: process.platform, arch: process.arch,
  sourceRevision: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim(),
  sourceDirty: Boolean(execFileSync('git', ['status', '--porcelain', '--untracked-files=normal'], { cwd: root, encoding: 'utf8' }).trim()),
  conditions: { absent: 'explicit missing Perfetto binary', fixtureDelayMs: 25, maxDurationMs: 2000, minSamples: 1 },
  attempts: [], verification: {}, result: 'running',
};

const site = createServer(async (request, response) => {
  if (request.url === '/data') {
    await delay(manifest.conditions.fixtureDelayMs);
    response.writeHead(200, { 'content-type': 'text/plain', 'cache-control': 'no-store' }).end('data');
  } else if (request.url === '/') {
    response.writeHead(200, { 'content-type': 'text/html' }).end(
      '<!doctype html><title>C33 controlled fixture</title><link rel="icon" href="data:,"><button id="start">Start</button><output></output>' +
      '<script>document.getElementById("start").onclick=async()=>{' +
      'const response=await fetch("/data"); await response.text();' +
      'if(response.ok) document.querySelector("output").textContent="Finished";}</script>',
    );
  } else {
    response.writeHead(404).end();
  }
});
const client = new Client({ name: 'agentic-debugger-c33-probe', version: '1.0.0' });
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [join(root, 'packages/server/dist/cli.mjs'), '--chrome-path', resolve(chromePath), '--offline',
    '--perfetto-path', join(folder, 'intentionally-missing-perfetto'), '--store-dir', join(folder, 'store')],
  cwd: root, stderr: 'ignore',
});

async function call(name, args) {
  const result = await client.callTool({ name, arguments: args }, { timeout: 5000 });
  if (result.isError) throw new Error(name + ' ' + result.structuredContent?.error?.code);
  return result.structuredContent;
}

async function job(tool, args) {
  const { jobId } = await call(tool, args);
  const deadline = performance.now() + 45_000;
  do {
    const status = await call('debug_status', { jobId });
    if (status.terminal) return status;
    await delay(50);
  } while (performance.now() < deadline);
  await call('debug_cancel', { jobId });
  throw new Error('Job deadline exceeded');
}

const resultPath = join(folder, 'result.json');
async function save() {
  await writeFile(resultPath, JSON.stringify(manifest, null, 2) + '\n');
}

let sessionId;
let connected;
try {
  await new Promise((ok, failed) => { site.once('error', failed); site.listen(0, '127.0.0.1', ok); });
  await client.connect(transport, { timeout: 5000 });
  connected = true;
  const origin = 'http://127.0.0.1:' + site.address().port;
  const connection = await job('debug_connect', { url: origin, revision: 'c33-controlled' });
  manifest.connection = { state: connection.state, errorCode: connection.error?.code ?? null };
  assert.equal(connection.state, 'succeeded');
  sessionId = connection.result.sessionId;
  const scenario = {
    schemaVersion: 1, name: 'c33-fixed-local-network-window', startUrl: origin,
    viewport: { width: 800, height: 600 }, measurement: { warmupRuns: 0, maxCaptureMs: 4000, settleMs: 100 },
    steps: [
      { id: 'start', action: 'click', locator: { css: '#start' } },
      { id: 'ready', action: 'waitFor', condition: { kind: 'textVisible', text: 'Finished' }, timeoutMs: 2000 },
    ],
    assertions: [{ id: 'ready-ui', kind: 'textVisible', text: 'Finished' }, { id: 'no-errors', kind: 'noPageErrors' }],
  };
  for (const arm of ['baseline', 'current']) {
    const row = { arm };
    manifest.attempts.push(row);
    try {
      const jobStatus = await job('debug_record', { sessionId, scenario, capture: 'standard', requestId: 'c33-' + arm });
      row.job = { state: jobStatus.state, errorCode: jobStatus.error?.code ?? null, runId: jobStatus.result?.runIds?.[0] };
      assert.equal(jobStatus.state, 'succeeded');
      const runId = row.job.runId;
      const { manifest: run } = await call('debug_inspect', { runId, refId: runId });
      const diagnosis = await job('debug_diagnose', { runId });
      const { report } = await call('debug_inspect', { runId, refId: diagnosis.result.reportId });
      row.capture = { status: run.status, assertions: run.assertions, environment: report.coverage.map(
        ({ sourceId, status, adapterVersion, observedCount, interval }) => ({ sourceId, status, adapterVersion, observedCount, interval })) };
      assert.equal(run.status, 'partial');
      assert.equal(report.coverage.find(item => item.sourceId === 'network')?.status, 'complete');
    } finally { await save(); }
  }

  const [baseline, current] = manifest.attempts.map(row => row.job.runId);
  const network = 'network.duration.max';
  const cpu = 'cpu.sample.weight';
  const arms = { baselineRunIds: [baseline], currentRunIds: [current] };
  const existing = await job('debug_compare', { ...arms, metricIds: [network] });
  const historical = await call('debug_inspect', { runId: baseline, refId: existing.result.comparisonId });
  manifest.legacy = { status: historical.comparison.metrics[network].status };
  assert.equal(manifest.legacy.status, 'unavailable');

  const comparisonJob = await job('debug_compare', { ...arms, schemaVersion: 2, metricIds: [network, cpu] });
  const comparisonId = comparisonJob.result.comparisonId;
  const { comparison } = await call('debug_inspect', { runId: baseline, refId: comparisonId });
  manifest.scoped = { comparisonId, comparability: comparison.comparability, metrics: comparison.metrics };
  assert.equal(comparison.metrics[network].status, 'measured');
  assert.equal(comparison.metrics[cpu].status, 'unavailable');

  const detail = await call('debug_inspect', { runId: baseline, refId: comparisonId, metricId: network, arm: 'baseline' });
  assert.equal(detail.comparison.attempts[0].eligibility, 'eligible');
  const bound = mission => ({ metricId: mission, operator: 'lte', value: manifest.conditions.maxDurationMs, unit: 'ms' });
  for (const [label, metric, status] of [['network', network, 'pass'], ['cpu', cpu, 'inconclusive']]) {
    const verdict = await job('debug_verify', {
      comparisonId, criteria: { minSuccessfulRunsPerVariant: manifest.conditions.minSamples, metrics: [bound(metric)] },
    });
    manifest.verification[label] = { verdict: verdict.result.verdict, verificationId: verdict.result.verificationId };
    assert.equal(verdict.result.verdict, status);
  }
  manifest.result = 'passed';
} catch (error) {
  manifest.result = 'failed';
  manifest.failure = error.message;
  process.exitCode = 1;
} finally {
  try {
    if (sessionId) {
      const close = await job('debug_close', { sessionId });
      manifest.cleanup = close.state;
    }
  } finally {
    if (connected) await client.close();
    if (site.listening) await new Promise(done => site.close(done));
    await save();
    console.log(JSON.stringify({ result: manifest.result, path: resultPath, failure: manifest.failure }));
  }
}
