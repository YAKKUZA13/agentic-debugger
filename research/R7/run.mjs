import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { arch, cpus, platform, release, totalmem } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { connectBrowser, ownedEnvironment } from '../../packages/server/src/browser.mjs';
import { scenarioSchema } from '../../packages/server/src/scenario.mjs';
import { baselineProfile, baselineProfileVersion } from '../../packages/server/src/trace-capture.mjs';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

const options = parseArgs({ allowPositionals: true, options: { pilot: { type: 'boolean' }, smoke: { type: 'boolean' } } });
const [chromePath, output = 'artifacts/R7'] = options.positionals;
assert(chromePath && !(options.values.pilot && options.values.smoke),
  'Usage: node research/R7/run.mjs <trusted-chrome> [private-output-root] [--pilot|--smoke]');
const expected = options.values.smoke ? 0 : options.values.pilot ? 5 : 10;
const cwd = resolve(import.meta.dirname, '..', '..');
const baseRevision = execFileSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8' }).trim();
const sha256 = value => createHash('sha256').update(value).digest('hex');
const tracked = ['packages/server/src/browser.mjs', 'packages/server/src/documents.mjs', 'packages/server/src/service.mjs', 'packages/server/src/trace-capture.mjs',
  'research/R7/run.mjs', 'research/R7/catalog-probe.mjs', 'research/B0/fixture.html', 'examples/catalog/index.html',
  'examples/catalog/catalog.mjs', 'examples/catalog/styles.css', 'package-lock.json'];
async function fingerprints() {
  return Object.fromEntries(await Promise.all(tracked.map(async path => [path, sha256(await readFile(join(cwd, path)))])));
}
const sourceHashes = await fingerprints();
const catalog = (await readFile(join(cwd, 'examples/catalog/index.html'), 'utf8'))
  .replace('<script type="module" src="/catalog.mjs"></script>',
    '<script type="module" src="/r7-catalog-probe.mjs"></script><script type="module" src="/catalog.mjs"></script>');
const catalogApp = await readFile(join(cwd, 'examples/catalog/catalog.mjs'));
const catalogProbe = await readFile(join(import.meta.dirname, 'catalog-probe.mjs'));
const styles = await readFile(join(cwd, 'examples/catalog/styles.css'));
const graphics = await readFile(join(cwd, 'research/B0/fixture.html'));
const parts = JSON.stringify(Array.from({ length: 120 }, (_, index) => ({
  name: `Part ${index + 1}`, code: `R7-${index + 1}`, stock: index + 10,
})));
const dir = resolve(output);
await mkdir(dir, { recursive: true });
const destination = await mkdtemp(join(dir, 'run-'));
const outPath = join(destination, 'result.json');
const config = { chromePath: resolve(chromePath), storeDir: join(destination, 'store'), offline: true, headless: true };
const seed = options.values.pilot ? 0x7bc690ef : 0x1aba2031;
const result = {
  schemaVersion: 1, baseRevision, sourceHashes, expected, seed, profileVersion: baselineProfileVersion,
  study: options.values.smoke ? 'stdio-smoke' : options.values.pilot ? 'pilot' : 'formal',
  environment: { node: process.version, os: platform(), arch: arch(), osRelease: release(), cpu: cpus()[0]?.model,
    logicalCpus: cpus().length, physicalMemoryBytes: totalmem(), headless: true },
  acceptance: { pairCount: expected, maxP95Perturbation: 0.05, maxThroughputDrop: 0.05, minimumIntervals: 100 },
  work: {},
};
let lastProbe;
const requestStats = { sdkRequests: 0 };

function send(response, data, mimeType = 'text/plain') {
  response.writeHead(200, { 'content-type': mimeType, 'cache-control': 'no-store' }).end(data);
}

const server = createServer(async (request, response) => {
  const route = request.url?.split('?')[0];
  if (route === '/metrics' && request.method === 'POST') {
    let payload = '';
    for await (const chunk of request) {
      payload += chunk;
      if (payload.length > 32768) { response.writeHead(413).end(); return; }
    }
    try { lastProbe = JSON.parse(payload); }
    catch { response.writeHead(400).end(); return; }
    response.writeHead(204).end();
  } else if (route === '/catalog') send(response, catalog, 'text/html; charset=utf-8');
  else if (route === '/graphics') send(response, graphics, 'text/html; charset=utf-8');
  else if (route === '/catalog.mjs') send(response, catalogApp, 'text/javascript');
  else if (route === '/r7-catalog-probe.mjs') send(response, catalogProbe, 'text/javascript');
  else if (route === '/styles.css') send(response, styles, 'text/css');
  else if (route === '/api/items') {
    await delay(45);
    send(response, parts, 'application/json');
  } else if (route === '/data') {
    await delay(125);
    send(response, 'fixture data');
  } else {
    if (route?.startsWith('/sdk/')) requestStats.sdkRequests++;
    response.writeHead(404).end();
  }
});

const save = () => writeFile(outPath, `${JSON.stringify(result, null, 2)}\n`);

function makeScenario(origin, workload) {
  const graphicsFixture = workload === 'webgl';
  const target = graphicsFixture ? '#start' : '#search button';
  const ready = graphicsFixture ? 'Ready' : '120 stocked parts';
  const finished = graphicsFixture ? 'Finished' : 'R7 finished';
  return scenarioSchema.parse({
    schemaVersion: 1, name: `R7 ${workload}`, startUrl: `${origin}/${graphicsFixture ? 'graphics?workload=graphics&history=no' : 'catalog'}`,
    viewport: graphicsFixture ? { width: 1920, height: 1080 } : { width: 1280, height: 800 },
    measurement: { warmupRuns: 0, maxCaptureMs: 20000, settleMs: 100 },
    steps: [
      { id: 'ready', action: 'waitFor', condition: { kind: 'textVisible', text: ready }, timeoutMs: 2000 },
      { id: 'submit', action: 'click', locator: { css: target } },
      { id: 'done', action: 'waitFor', condition: { kind: 'textVisible', text: finished }, timeoutMs: 10000 },
    ],
    assertions: [{ id: 'finished', kind: 'textVisible', text: finished }, { id: 'no-errors', kind: 'noPageErrors' }],
  });
}

function randomSource(initial) {
  let state = initial;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 0x100000000;
  };
}

function blockOrder(count, rng) {
  const order = Array.from({ length: count }, (_value, index) => index % 2 ? ['baseline', 'reference'] : ['reference', 'baseline']);
  for (let index = order.length - 1; index > 0; index--) {
    const swap = Math.floor(rng() * (index + 1));
    [order[index], order[swap]] = [order[swap], order[index]];
  }
  return order;
}

const sorted = values => [...values].sort((a, b) => a - b);
const nearest = (values, p) => sorted(values)[Math.ceil(values.length * p) - 1] ?? null;
function median(values) {
  if (!values.length) return null;
  const ordered = sorted(values);
  return (ordered[Math.floor((ordered.length - 1) / 2)] + ordered[Math.ceil((ordered.length - 1) / 2)]) / 2;
}

function probe(workload, observation) {
  if (observation?.status !== 'ready' || !Array.isArray(observation.timestamps)) return { eligible: false, status: observation?.status ?? 'missing' };
  const intervals = observation.timestamps.slice(1).map((mark, index) => mark - observation.timestamps[index]);
  const catalogWork = workload === 'catalog';
  const operations = catalogWork ? observation.operations : intervals.length;
  const elapsed = catalogWork ? observation.operationWallMs : observation.timestamps.at(-1) - observation.timestamps[0];
  const eligible = intervals.length >= result.acceptance.minimumIntervals && intervals.every(interval => Number.isFinite(interval) && interval > 0) &&
    Number.isFinite(elapsed) && elapsed > 0 && (catalogWork ? operations === 24 : observation.markers === 302);
  return { ...observation, eligible, n: intervals.length, elapsedMs: elapsed,
    throughputPerSecond: operations * 1000 / elapsed, p50Ms: nearest(intervals, 0.5), p95Ms: nearest(intervals, 0.95), p99Ms: nearest(intervals, 0.99) };
}

async function attempt(connection, workload, scenario, mode) {
  lastProbe = undefined;
  const started = performance.now();
  const signal = AbortSignal.timeout(30000);
  try {
    const native = mode === 'reference' ? await connection.runReference(scenario, signal) :
      await connection.capture(scenario, { runId: `run-${randomUUID()}`, signal, mode: baselineProfile });
    const measurements = probe(workload, lastProbe);
    const functional = native.assertions.length === 2 && native.assertions.every(assertion => assertion.status === 'pass') &&
      native.steps.length === 3 && native.steps.every(step => step.status === 'pass');
    return { mode, elapsedMs: performance.now() - started, measurements, functional,
      capture: mode === 'baseline' ? { status: native.status, trace: native.trace,
        coverage: native.coverage.map(({ sourceId, status, observedCount }) => ({ sourceId, status, observedCount })) } : undefined,
      eligible: measurements.eligible && functional && (mode === 'reference' || (native.status === 'completed' && native.trace === false)),
    };
  } catch (error) {
    return { mode, eligible: false, elapsedMs: performance.now() - started, error: { code: error.code, name: error.name },
      measurements: probe(workload, lastProbe) };
  }
}

function statistics(work) {
  const valid = work.blocks.filter(block => block.delta);
  const frame = valid.map(block => block.delta.p95);
  const throughput = valid.map(block => block.delta.throughputDrop);
  const summarize = values => ({ median: median(values), iqr: values.length ? [nearest(values, 0.25), nearest(values, 0.75)] : null,
    minimum: sorted(values)[0] ?? null, maximum: nearest(values, 1) });
  const quality = Math.abs(median(frame)) <= result.acceptance.maxP95Perturbation &&
    median(throughput) <= result.acceptance.maxThroughputDrop;
  return { valid: valid.length, blockCount: work.blocks.length, frameP95Delta: summarize(frame), throughputDrop: summarize(throughput),
    verdict: valid.length !== expected || !work.warmup?.eligible ? 'inconclusive' : options.values.pilot ? 'pilot-only' : quality ? 'pass' : 'fail' };
}

async function runPairs(origin) {
  const connection = await connectBrowser(config, `${origin}/catalog`, AbortSignal.timeout(20000));
  const rng = randomSource(seed);
  result.environment = { ...result.environment, ...connection.metadata };
  try {
    for (const workload of ['catalog', 'webgl']) {
      const current = makeScenario(origin, workload);
      const work = { scenario: { ...current, startUrl: new URL(current.startUrl).pathname + new URL(current.startUrl).search }, blocks: [] };
      result.work[workload] = work;
      work.warmup = await attempt(connection, workload, current, 'reference');
      const order = blockOrder(expected, rng);
      for (const [index, arms] of order.entries()) {
        const block = { index: index + 1, arms: [] };
        work.blocks.push(block);
        for (const mode of arms) {
          block.arms.push(await attempt(connection, workload, current, mode));
          await save();
        }
        const [reference, baseline] = ['reference', 'baseline'].map(name => block.arms.find(arm => arm.mode === name));
        if (reference.eligible && baseline.eligible) {
          block.delta = { p95: baseline.measurements.p95Ms / reference.measurements.p95Ms - 1,
            throughputDrop: 1 - baseline.measurements.throughputPerSecond / reference.measurements.throughputPerSecond };
        }
        await save();
      }
      work.statistics = statistics(work);
    }
  } finally { await connection.close(); }
}

async function smoke(origin) {
  const client = new Client({ name: 'agentic-debugger-r7-mcp', version: '1.0.0' });
  const transport = new StdioClientTransport({ command: process.execPath, env: ownedEnvironment(), stderr: 'ignore', args: [
    join(cwd, 'packages/server/dist/cli.mjs'), '--chrome-path', config.chromePath, '--store-dir', config.storeDir, '--offline',
    '--perfetto-path', join(destination, 'intentionally-missing-perfetto'),
  ] });
  async function call(name, args) {
    const message = await client.callTool({ name, arguments: args }, { timeout: 5000 });
    assert(!message.isError, `${name} raised ${message.structuredContent?.error?.code ?? 'unknown error'}`);
    return message.structuredContent;
  }
  async function job(name, args) {
    const { jobId } = await call(name, args);
    const deadline = performance.now() + 30000;
    while (performance.now() < deadline) {
      const status = await call('debug_status', { jobId });
      if (status.terminal) return status;
      await delay(100);
    }
    await call('debug_cancel', { jobId });
    throw new Error('Public baseline smoke exceeded its wait deadline');
  }
  let sessionId;
  await client.connect(transport, { timeout: 8000 });
  try {
    const capability = await call('debug_capabilities', {});
    const connected = await job('debug_connect', { url: `${origin}/catalog` });
    sessionId = connected.result?.sessionId;
    assert(sessionId);
    const recorded = await job('debug_record', { sessionId, capture: baselineProfile, scenario: makeScenario(origin, 'catalog') });
    const runId = recorded.result?.runIds?.[0];
    assert(runId);
    const { manifest } = await call('debug_inspect', { runId, refId: runId });
    const diagnosed = await job('debug_diagnose', { runId });
    const { report } = await call('debug_inspect', { runId, refId: diagnosed.result.reportId });
    const replay = await job('debug_replay', { sessionId, scenarioId: recorded.result.scenarioId });
    result.smoke = { capability: capability.backends.baseline, perfetto: capability.backends.perfetto,
      manifest, coverage: report.coverage.map(({ sourceId, status }) => ({ sourceId, status })), replay: replay.result };
    assert.equal(manifest.status, 'completed');
    assert.equal(manifest.captureMode, baselineProfile);
    assert(!manifest.artifacts.some(item => item.kind === 'trace'));
    assert.equal(result.smoke.coverage.find(source => source.sourceId === 'perfetto')?.status, 'not-applicable');
    assert.equal(replay.result?.status, 'complete');
  } finally {
    try { if (sessionId) result.close = await job('debug_close', { sessionId }); }
    finally { await client.close(); }
  }
}

try {
  await new Promise((ready, fail) => { server.once('error', fail); server.listen(0, '127.0.0.1', ready); });
  const origin = `http://127.0.0.1:${server.address().port}`;
  if (options.values.smoke) await smoke(origin);
  else await runPairs(origin);
} catch (error) {
  result.runnerError = { name: error.name, code: error.code, message: error.message };
  process.exitCode = 1;
} finally {
  await new Promise(ready => server.close(ready));
  result.noSdkRequests = requestStats.sdkRequests === 0;
  result.sourceStable = JSON.stringify(sourceHashes) === JSON.stringify(await fingerprints());
  result.exactAtlas = 'blocked';
  await save();
  console.log(JSON.stringify({ resultFile: outPath, workloads: Object.fromEntries(Object.entries(result.work)
    .map(([name, work]) => [name, work.statistics])), smoke: result.smoke?.manifest.status }));
}
