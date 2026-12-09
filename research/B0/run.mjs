import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { arch, platform, release } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

const root = resolve(import.meta.dirname, '..', '..');
const lifecycleOnly = process.argv.includes('--lifecycle-only');
const [chromePath, perfettoPath, output = 'artifacts/B0'] = process.argv.slice(2).filter(argument => argument !== '--lifecycle-only');
assert(chromePath && perfettoPath, 'Usage: node research/B0/run.mjs <trusted-chrome> <trusted-perfetto|-> [private-output-root]');
const revision = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
const fixture = await readFile(new URL('./fixture.html', import.meta.url));
const outputRoot = resolve(output);
await mkdir(outputRoot, { recursive: true });
const destination = await mkdtemp(join(outputRoot, 'run-'));
const resultPath = join(destination, 'result.json');
const probeRows = [];
const result = {
  schemaVersion: 1,
  revision,
  fixtureSha256: createHash('sha256').update(fixture).digest('hex'),
  machine: { os: platform(), arch: arch(), osRelease: release(), node: process.version },
  attempts: [],
  verdicts: {},
};

const site = createServer(async (request, response) => {
  const { pathname } = new URL(request.url, 'http://127.0.0.1');
  if (pathname === '/data') {
    await delay(125);
    response.writeHead(200, { 'content-type': 'text/plain', 'cache-control': 'no-store' }).end('fixture data');
    return;
  }
  if (pathname === '/metrics' && request.method === 'POST') {
    let payload = '';
    for await (const chunk of request) {
      payload += chunk;
      if (payload.length > 32_768) {
        response.writeHead(413).end();
        return;
      }
    }
    try { probeRows.push(JSON.parse(payload)); } catch { response.writeHead(400).end(); return; }
    response.writeHead(204).end();
    return;
  }
  if (pathname === '/') {
    response.writeHead(200, { 'content-type': 'text/html', 'cache-control': 'no-store' }).end(fixture);
    return;
  }
  response.writeHead(404).end();
});

async function save() {
  await writeFile(resultPath, `${JSON.stringify(result, null, 2)}\n`);
}

function safeError(error) {
  return { code: error.code ?? null, name: error.name ?? null };
}

function locator(css) {
  return { kind: 'visible', locator: { css } };
}

function scenario(origin, { name, workload, history = false, warmupRuns = 0, missing = false }) {
  const ready = missing ? '#missing-ready-selector' : '#start';
  return {
    schemaVersion: 1,
    name,
    startUrl: `${origin}/?workload=${workload}&history=${history ? 'yes' : 'no'}`,
    viewport: { width: 1920, height: 1080 },
    measurement: { warmupRuns, maxCaptureMs: 20000, settleMs: 150 },
    steps: [
      { id: 'ready', action: 'waitFor', condition: locator(ready), timeoutMs: 650 },
      { id: 'start', action: 'click', locator: { css: '#start' } },
      { id: 'complete', action: 'waitFor', condition: { kind: 'textVisible', text: 'Finished' }, timeoutMs: 10000 },
    ],
    assertions: [{ id: 'finished', kind: 'textVisible', text: 'Finished' }, { id: 'error-free', kind: 'noPageErrors' }],
  };
}

function summarizeProbe(probe) {
  const { timestamps = [], ...measurements } = probe;
  const intervals = timestamps.slice(1).map((value, index) => value - timestamps[index]);
  const ordered = [...intervals].sort((a, b) => a - b);
  return {
    ...measurements,
    intervalsMs: intervals,
    elapsedMs: timestamps.length > 1 ? timestamps.at(-1) - timestamps[0] : null,
    nearestRankP95Ms: ordered.at(Math.ceil(ordered.length * 0.95) - 1) ?? null,
  };
}

async function localProvenance(store, runId) {
  assert(/^run-[a-zA-Z0-9-]+$/.test(runId), 'Unexpected run reference');
  const { reason, environment, limitations, artifacts } = JSON.parse(await readFile(join(store, 'runs', runId, 'manifest.json'), 'utf8'));
  const { browserVersion, backendVersion, backendSchemaHash, perfettoVersion, headless } = environment;
  return {
    reason: reason ?? null,
    environment: { browserVersion, backendVersion, backendSchemaHash, perfettoVersion, headless },
    limitSignals: {
      observerEpochChanged: limitations.some(line => line.includes('changed the document epoch')),
      finalizeFailed: limitations.some(line => line.includes('trace could not be finalized')),
      traceUnavailable: limitations.some(line => line.includes('No bounded Chrome trace')),
    },
    artifacts: artifacts.map(({ id, kind, bytes, sha256 }) => ({ id, kind, bytes, sha256 })),
  };
}

async function withDebugger(origin, name, perfetto, work) {
  const client = new Client({ name: 'agentic-debugger-baseline-reproduction', version: '1.0.0' });
  const cli = join(root, 'packages', 'server', 'dist', 'cli.mjs');
  const store = join(destination, name);
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [cli, '--offline', '--store-dir', store, '--chrome-path', resolve(chromePath), '--perfetto-path', perfetto],
    cwd: root,
    stderr: 'ignore',
  });
  const clientErrors = [];
  client.onerror = error => clientErrors.push(safeError(error));

  async function call(tool, args = {}) {
    const response = await client.callTool({ name: tool, arguments: args }, { timeout: 5000 });
    if (response.isError) {
      const code = response.structuredContent?.error?.code ?? 'MCP_TOOL_FAILED';
      throw Object.assign(new Error(`${tool}: ${code}`), { code });
    }
    return response.structuredContent;
  }

  async function job(tool, args) {
    const { jobId } = await call(tool, args);
    const start = performance.now();
    const phases = [];
    while (performance.now() - start < 120000) {
      const state = await call('debug_status', { jobId });
      if (state.phase !== undefined && phases.at(-1)?.phase !== state.phase) {
        phases.push({ phase: state.phase, elapsedMs: performance.now() - start });
      }
      if (state.terminal) {
        return { jobId, state: state.state, code: state.error?.code ?? null, result: state.result,
          elapsedMs: performance.now() - start, observedJobPhases: phases };
      }
      await delay(100);
    }
    await call('debug_cancel', { jobId });
    throw Object.assign(new Error('Client poll deadline exceeded'), { code: 'PROBE_TIMEOUT' });
  }

  await client.connect(transport, { timeout: 5000 });
  let sessionId;
  try {
    const capabilities = await call('debug_capabilities');
    result[name] = { capabilities, clientErrors };
    const connection = await job('debug_connect', { url: origin, revision });
    result[name].connect = connection;
    sessionId = connection.result?.sessionId;
    assert(sessionId, `Unable to connect for ${name}`);

    async function record(input, label, requestId) {
      const observed = probeRows.length;
      const row = { label, scenario: { ...input, startUrl: new URL(input.startUrl).search }, requestId };
      result.attempts.push(row);
      try {
        const recorded = await job('debug_record', { sessionId, scenario: input, capture: 'extended', requestId });
        row.job = recorded;
        const runId = recorded.result?.runIds?.[0];
        if (runId) {
          const { manifest } = await call('debug_inspect', { runId, refId: runId });
          const found = await job('debug_diagnose', { runId });
          const { report } = await call('debug_inspect', { runId, refId: found.result.reportId });
          row.run = {
            id: runId,
            status: manifest.status,
            coverage: report.coverage.map(({ sourceId, status, observedCount, reasons }) => ({ sourceId, status, observedCount, reasons })),
            metrics: report.metrics,
            assertions: manifest.assertions,
            steps: manifest.steps,
            ...await localProvenance(store, runId),
          };
        }
      } catch (error) {
        row.error = safeError(error);
      } finally {
        row.independentProbe = probeRows.slice(observed).map(summarizeProbe);
        await save();
      }
      return row;
    }

    await work({ call, job, record });
  } finally {
    try {
      if (sessionId) result[name].close = await job('debug_close', { sessionId });
    } finally {
      await client.close();
      await save();
    }
  }
}

try {
  await new Promise((ready, fail) => { site.once('error', fail); site.listen(0, '127.0.0.1', ready); });
  const origin = `http://127.0.0.1:${site.address().port}`;
  const normal = scenario(origin, { name: 'simple-normal', workload: 'simple' });
  const nativePerfetto = perfettoPath === '-' ? join(destination, 'no-perfetto-supplied') : resolve(perfettoPath);
  await withDebugger(origin, 'presentBackend', nativePerfetto, async ({ record }) => {
    await record(normal, 'F02-static-document-control', 'simple-control');
    await record(scenario(origin, { name: 'simple-history', workload: 'simple', history: true }),
      'F02-same-document-hash-changes', 'history-changes');
    if (lifecycleOnly) return;
    await record(scenario(origin, { name: 'graphics', workload: 'graphics', warmupRuns: 1 }),
      'F01-F03-local-webgl-pilot', 'graphics-pilot');
    const notReady = scenario(origin, { name: 'bad-warmup', workload: 'simple', warmupRuns: 1, missing: true });
    await record(notReady, 'F05-warmup-timeout-1', 'readiness-1');
    await record(notReady, 'F05-warmup-timeout-2', 'readiness-2');
    await record(normal, 'F05-known-ready-control', 'readiness-control');
  });
  if (!lifecycleOnly) await withDebugger(origin, 'missingBackend', join(destination, 'intentionally-missing-perfetto'), async ({ call, job, record }) => {
    const baseline = await record(normal, 'F04-partial-baseline', 'partial-baseline');
    const current = await record(normal, 'F04-partial-current', 'partial-current');
    if (baseline.run && current.run) {
      const comparison = await job('debug_compare', {
        baselineRunIds: [baseline.run.id],
        currentRunIds: [current.run.id],
        metricIds: ['network.duration.max'],
      });
      if (comparison.result?.comparisonId) {
        const details = await call('debug_inspect', { runId: baseline.run.id, refId: comparison.result.comparisonId });
        result.verdicts.networkComparisonWithoutPerfetto = details.comparison;
      } else result.verdicts.networkComparisonWithoutPerfetto = comparison;
    }
  });
} catch (error) {
  result.error = safeError(error);
  process.exitCode = 1;
} finally {
  if (site.listening) await new Promise(done => site.close(done));
  await save();
  console.log(resultPath);
}
