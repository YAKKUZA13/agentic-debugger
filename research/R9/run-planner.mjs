import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { planCapture } from '../../packages/server/src/analysis/planner.mjs';
import { measured, normalizeEvidence, semanticHash } from '../../packages/server/src/evidence/index.mjs';
import { ArtifactStore } from '../../packages/server/src/storage/store.mjs';
import { fixtureScope } from '../R8/run.mjs';

const root = resolve(import.meta.dirname, '..', '..');
const available = Object.freeze({ status: 'available' });
const experimental = Object.freeze({ status: 'experimental' });
export const fixtureContext = Object.freeze({
  sessionId: 'session-local-control', busy: false,
  backends: { baseline: available, cdpCpu: experimental, cdpTrace: available, chrome: available, devtools: available,
    perfetto: available, cdpMemory: experimental, webmcp: { status: 'disabled' } },
});

export function networkFixture({ complete = true, trustedClock = true } = {}) {
  const runId = 'run-r9-network-control';
  const scope = { targetId: 'network-controlled-target' };
  const observations = [{
    id: 'network-controlled-observation', kind: 'network', sourceId: 'network', sourceRefs: [],
    context: { ...scope, clockId: 'network-clock' }, startMs: 1, endMs: 26,
    metrics: { duration: measured(25, 'ms', 'cdp-request-to-loading-finished') }, data: { statusCode: 200 },
  }];
  const coverage = [{ sourceId: 'network', adapterVersion: '2', status: complete ? 'complete' : 'partial', scope,
    observedCount: 1, droppedCount: complete ? 0 : 1, reasons: [],
    interval: { clockId: 'network-clock', startMs: 0, endMs: 80 }, limits: { windowDefinition: 'workload-actions-and-settle' } },
  { sourceId: 'perfetto', adapterVersion: '1', status: 'unavailable', scope: {}, observedCount: 0, reasons: ['No trace needed'] }];
  const clocks = [{ clockId: 'network-clock', nativeUnit: 's', status: trustedClock ? 'verified' : 'unverified',
    method: 'cdp-renderer-timeticks', captureStartNative: 30 }];
  const evidence = normalizeEvidence({ runId, observations, coverage, clocks });
  return { evidence, manifest: { runId, status: 'partial', captureMode: 'baseline', durationMs: 60,
    scenarioHash: 'network-r9-fixture', assertions: [{ id: 'check', status: 'pass' }],
    artifacts: [{ id: evidence.artifactId, kind: 'evidence' }] } };
}

export function layoutFixture(verified) {
  const entry = fixtureScope({ id: 'r9-layout-control', clocks: [{ id: 'doc', known: verified }], rows: [
    ['frame', 'frame', 'browser-loaf', 50, 90, 'doc', 'target', 'document', null],
    ['layout', 'layout', 'perfetto-layout', 55, 60, 'doc', 'target', 'document', 'thread'],
  ] });
  return {
    manifest: { ...entry.manifest, status: 'completed' },
    evidence: normalizeEvidence({ runId: entry.manifest.runId, observations: entry.observations,
      coverage: entry.coverage, clocks: entry.clocks }),
  };
}

export function runPlannerFixtures() {
  const fullRequested = ['baseline', 'cdp-full', 'cpu', 'allocations', 'heap'];
  const cases = [
    { id: 'healthy-network', input: { focus: 'network' }, context: { entry: networkFixture() }, expected: [] },
    { id: 'unverified-network-clock', input: { focus: 'network' }, context: { entry: networkFixture({ trustedClock: false }) }, expected: ['baseline'] },
    { id: 'unrelated-network-does-not-cover-retention', input: { focus: 'network', hypothesis: 'retention' },
      context: { entry: networkFixture() }, expected: ['heap'] },
    { id: 'same-frame-layout-offline', input: { focus: 'layout' }, context: { entry: layoutFixture(true) }, expected: [] },
    { id: 'layout-clock-is-not-equivalent', input: { focus: 'layout' }, context: { entry: layoutFixture(false) }, expected: ['trace-layout-v1'] },
    { id: 'worker-dependency-unsupported', input: { focus: 'worker' }, context: {}, expected: [] },
    { id: 'inactive-session-and-limits', input: { focus: 'network', allowIntrusive: true, requestedProfiles: fullRequested,
      budget: { maxPasses: 1, captureMs: 2000, totalCaptureMs: 2000 } }, context: { busy: true }, expected: ['baseline'] },
  ];
  return cases.map(({ id, input, context, expected }) => {
    const start = performance.now();
    const proposal = planCapture(input, { ...fixtureContext, ...context });
    const plannerMs = performance.now() - start;
    const availablePasses = proposal.passes.filter(item => !['over-budget', 'unavailable', 'incompatible'].includes(item.status));
    assert.deepEqual(availablePasses.map(item => item.profile.id), expected, id);
    assert.deepEqual(planCapture(input, { ...fixtureContext, ...context }), proposal, id);
    return { id, input, fixtureEvidenceSha256: context.entry ? semanticHash(context.entry.evidence) : undefined,
      expected, plannerMs, resultBytes: Buffer.byteLength(JSON.stringify(proposal)), proposal,
      fixedFull: { suggestedProfiles: fullRequested, plannedPasses: fullRequested.length, executed: false },
      targeted: { admittedProfiles: availablePasses.map(item => item.profile.id), plannedPasses: proposal.budget.plannedPasses, executed: false } };
  });
}

export async function planStdioProbe() {
  const temp = await realpath(tmpdir());
  const directory = await mkdtemp(join(temp, 'ad-r9-plan-'));
  const client = new Client({ name: 'planner-control', version: '1.0.0' });
  const transport = new StdioClientTransport({
    command: process.execPath, args: [join(root, 'packages/server/dist/cli.mjs'), '--offline', '--read-only', '--store-dir', directory],
  });
  let connected;
  try {
    const store = await ArtifactStore.open(directory);
    await store.close();
    await client.connect(transport, { timeout: 5000 });
    connected = true;
    const list = await client.listTools();
    const catalogue = list.tools.find(item => item.name === 'debug_plan');
    assert.equal(catalogue.annotations.readOnlyHint, true);
    const result = await client.callTool({ name: 'debug_plan', arguments: { focus: 'memory' } }, { timeout: 5000 });
    assert.equal(result.isError, undefined);
    assert.equal(result.structuredContent.passes[0].profile.id, 'heap');
    assert.equal(result.structuredContent.passes[0].status, 'unavailable');
    const before = await client.readResource({ uri: 'debug://index' });
    assert.deepEqual(JSON.parse(before.contents[0].text).runs, []);
    const bytes = Buffer.byteLength(JSON.stringify(result));
    assert.ok(bytes < 32 * 1024);
    return { responseBytes: bytes, readOnly: true, sessionsLaunched: 0, confirmedStoreRuns: 0, result: result.structuredContent };
  } finally {
    if (connected) await client.close();
    const target = await realpath(directory);
    if (dirname(target) === temp && basename(target).startsWith('ad-r9-plan-')) await rm(target, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = {
    schemaVersion: 1, environment: { node: process.version, os: process.platform, arch: process.arch, browser: 'not used' },
    fixedAndTargeted: 'Control compares proposed pass counts. Neither plan was executed.',
  };
  try {
    result.fixtures = runPlannerFixtures();
    result.stdio = await planStdioProbe();
    result.status = 'pass';
  } catch (error) {
    result.status = 'fail';
    result.failure = error.message;
    process.exitCode = 1;
  }
  if (process.argv[2]) await writeFile(process.argv[2], JSON.stringify(result, null, 2) + '\n');
  else process.stdout.write(JSON.stringify(result, null, 2) + '\n');
}
