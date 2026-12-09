import assert from 'node:assert/strict';
import { createWriteStream } from 'node:fs';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { createGzip } from 'node:zlib';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { ArtifactStore } from '../../packages/server/src/storage/store.mjs';
import { measured, normalizedArtifactId } from '../../packages/server/src/evidence/index.mjs';

const root = resolve(import.meta.dirname, '..', '..');
const limit = 32 * 1024;
const privateCanary = 'fixture-auth-token-private-value-never-in-public-response';
const byteSize = data => Buffer.byteLength(JSON.stringify(data), 'utf8');

function sourceRows(runId, count) {
  const clockId = 'c38-clock';
  const context = { clockId, targetId: 'target-fixture', documentId: 'document-fixture' };
  const observations = Array.from({ length: count }, (_, index) => ({
    id: 'fixture-observation-' + index.toString().padStart(6, '0'), sourceId: 'network', kind: 'network', context,
    startMs: index, endMs: index + 0.5,
    metrics: { duration: measured(0.5, 'ms', 'fixture-source-clock') },
    label: privateCanary, data: { privateValue: privateCanary, method: 'GET' },
    sourceRefs: [{ artifactId: normalizedArtifactId(runId) }],
  }));
  const coverage = [
    { sourceId: 'network', adapterVersion: '1', status: 'complete', scope: { targetId: context.targetId }, observedCount: count, reasons: [] },
    { sourceId: 'perfetto', adapterVersion: '1', status: 'unavailable', scope: {}, observedCount: 0, reasons: ['Trace processor unavailable'] },
  ];
  return { observations, coverage, clocks: [{ clockId, nativeUnit: 'ms', status: 'verified', method: 'fixture-clock' }] };
}

function fixtureReport(runId, evidence, count = 12) {
  const findings = Array.from({ length: count }, (_, i) => ({
    id: 'fixture-finding-' + i.toString().padStart(4, '0'), ruleId: 'controlled-network-candidate', ruleVersion: '1', category: 'network',
    assessment: 'candidate', severity: 'warning',
    summary: 'A controlled network observation needs a dependency proof before causal verification.',
    evidence: evidence.observations.slice(0, 7).map(row => ({ artifactId: normalizedArtifactId(runId), observationId: row.id })),
    missingEvidence: ['The application dependency was not observed.', 'Perfetto coverage remains unavailable.'],
    suggestedChecks: ['Inspect the declared network scope and matching criterion.'],
  }));
  return {
    schemaVersion: 1, analyzerVersion: 'controlled-fixture', rulesetHash: 'held-out-rules', configurationHash: 'held-out-config',
    runId, status: 'partial',
    metrics: {
      'network.duration.max': measured(0.5, 'ms', 'fixed-count-held-out-network-test'),
      'cpu.sample.weight': { status: 'unavailable', unit: 'ms', reason: 'Probe unavailable' },
    },
    coverage: evidence.coverage, findings, artifactIds: [normalizedArtifactId(runId)],
    limitations: ['Fixture data expresses controlled evidence and its missing prerequisites.'],
  };
}

async function syntheticTrace(path, count) {
  async function* events() {
    yield '{"traceEvents":[';
    for (let first = 0; first < count; first += 1000) {
      const stop = Math.min(count, first + 1000);
      let chunk = '';
      for (let index = first; index < stop; index++) {
        chunk += (index ? ',' : '') + '{"ph":"i","name":"fixture-event","ts":' + index + ',"pid":1,"tid":1}';
      }
      yield chunk;
    }
    yield ']}';
  }
  await pipeline(Readable.from(events()), createGzip(), createWriteStream(path, { mode: 0o600, flags: 'wx' }));
}

async function makeFixtures(store, includeStress) {
  const scenario = await store.saveScenario({ name: 'R9 held-out response fixtures' });
  const primary = await store.beginRun(scenario);
  const evidence = sourceRows(primary.runId, 20);
  await store.finalizeRun(primary.runId, { status: 'partial', evidence });
  const { reportId } = await store.saveReport(primary.runId, fixtureReport(primary.runId, evidence));
  const evidenceRefs = evidence.observations.map(row => ({ artifactId: normalizedArtifactId(primary.runId), observationId: row.id }));

  const { comparisonId } = await store.saveComparison({
    schemaVersion: 2, baselineRunIds: [primary.runId], currentRunIds: [primary.runId],
    comparability: { status: 'comparable', reasons: [] }, counts: { baseline: {}, current: {} },
    metrics: Object.fromEntries(Array.from({ length: 10 }, (_, index) => {
      const arm = { n: 1, median: 24 + index, attempts: [{ runId: primary.runId, eligibility: 'eligible', evidenceRefs: evidenceRefs.slice(0, 7),
        method: 'held-out-compatible-scope', windowId: 'fixture-demo-window', unit: 'ms' }] };
      return ['metric-' + index, { status: 'measured', unit: 'ms', baseline: arm, current: arm }];
    })),
  });
  const { verificationId } = await store.saveVerification({
    schemaVersion: 2, comparisonId, runIds: [primary.runId], acceptanceStatus: 'fail', nativeVerificationStatus: 'fail', status: 'fail',
    criteriaId: 'criteria-' + 'b'.repeat(64), criteriaHash: 'c'.repeat(64), experimentId: 'experiment-fixture',
    checks: [
      { criterionId: 'functional', status: 'pass', evidenceRefs: [primary.runId] },
      { criterionId: 'registered-threshold', status: 'fail', observed: 24, unit: 'ms', evidenceRefs: evidenceRefs.slice(0, 8) },
      { criterionId: 'missing-cpu-window', status: 'inconclusive', reason: 'Required profile unavailable', evidenceRefs: [] },
    ],
    limitations: ['Held-out synthetic presentation control.'],
  });

  let stress;
  if (includeStress) {
    const incoming = await store.beginRun(scenario);
    const rawEventCount = 1_000_000;
    const retainedObservationCount = 20_000;
    await syntheticTrace(incoming.tracePath, rawEventCount);
    const data = sourceRows(incoming.runId, retainedObservationCount);
    const longMethod = '⚙'.repeat(512);
    data.observations[0].metrics = Object.fromEntries(Array.from({ length: 128 }, (_, i) =>
      ['large-measurement-' + i, measured(i, 'count', longMethod)]));
    for (let i = 0; i < 80; i++) data.coverage.push({
      sourceId: 'omitted-axis-' + i, adapterVersion: '1', status: 'unavailable', scope: {}, observedCount: 0, reasons: ['⚙'.repeat(512)],
    });
    const run = await store.finalizeRun(incoming.runId, { status: 'partial', evidence: data });
    assert.ok(run.artifacts.some(item => item.kind === 'trace'));
    const largeReport = await store.saveReport(incoming.runId, fixtureReport(incoming.runId, data, 32));
    stress = {
      runId: incoming.runId, reportId: largeReport.reportId, rawEventCount, retainedObservationCount,
      oversizedObservationId: data.observations[0].id,
      rawArtifact: run.artifacts.find(item => item.kind === 'trace'),
    };
  }
  return { runId: primary.runId, reportId, comparisonId, verificationId, stress };
}

function protectedPredicates(type, inspection) {
  const value = inspection[type];
  if (type === 'report') {
    const missing = value.coverage.some(item => item.sourceId === 'perfetto' &&
      (item.status === 'unavailable' || item.statuses?.unavailable > 0));
    const candidate = value.findings.some(item => item.assessment === 'candidate' && item.evidence.length > 0 && item.missingEvidence.length > 0);
    return { reportStatus: value.status, missing, candidate, networkUnit: value.metrics['network.duration.max'].unit };
  }
  if (type === 'comparison') return {
    status: value.comparability.status, metrics: Object.keys(value.metrics), scopedN: value.metrics['metric-0'].baseline.n,
  };
  return {
    acceptance: value.acceptanceStatus, native: value.nativeVerificationStatus, criteria: value.criteriaHash,
    checks: value.checks.map(item => [item.criterionId, item.status, item.evidenceRefs.length > 0]),
  };
}

export async function probeCompact({ includeStress = false } = {}) {
  const temp = await realpath(tmpdir());
  const directory = await mkdtemp(join(temp, 'ad-r9-compact-'));
  const client = new Client({ name: 'evidence-compression-proof', version: '1.0.0' });
  const transport = new StdioClientTransport({
    command: process.execPath, args: [join(root, 'packages/server/dist/cli.mjs'), '--offline', '--read-only', '--store-dir', directory],
  });
  let connected;
  try {
    const store = await ArtifactStore.open(directory);
    let fixtures;
    try { fixtures = await makeFixtures(store, includeStress); }
    finally { await store.close(); }
    await client.connect(transport, { timeout: 5000 });
    connected = true;

    async function call(name, args) {
      const response = await client.callTool({ name, arguments: args }, { timeout: 10000 });
      assert.ok(byteSize(response) <= limit);
      assert.ok(!JSON.stringify(response).includes(privateCanary));
      return response;
    }

    const comparisons = [];
    for (const [type, refId] of [['report', fixtures.reportId], ['comparison', fixtures.comparisonId], ['verification', fixtures.verificationId]]) {
      const request = { runId: fixtures.runId, refId };
      const detail = await call('debug_inspect', { ...request, detail: 'evidence' });
      const compact = await call('debug_inspect', { ...request, detail: 'compact' });
      assert.equal(detail.isError, undefined);
      assert.equal(compact.isError, undefined);
      assert.equal(detail.structuredContent.compactVersion, undefined);
      assert.equal(compact.structuredContent.compactVersion, 'diagnostic-compact-v1');
      const indicators = protectedPredicates(type, compact.structuredContent);
      assert.deepEqual(indicators, protectedPredicates(type, detail.structuredContent));
      const repeat = await call('debug_inspect', { ...request, detail: 'compact' });
      assert.deepEqual(repeat, compact);
      assert.ok(byteSize(compact) < byteSize(detail), type);
      comparisons.push({ type, refId, detailBytes: byteSize(detail), compactBytes: byteSize(compact),
        indicators, preserved: true, repeatIdentical: true });
    }

    let stress;
    if (fixtures.stress) {
      const { runId, reportId, rawEventCount, retainedObservationCount, oversizedObservationId, rawArtifact } = fixtures.stress;
      const observation = await call('debug_query', { runId, queryId: 'timeline.window', limit: 1 });
      assert.equal(observation.structuredContent.rows[0].id, oversizedObservationId);
      assert.equal(observation.structuredContent.rows[0].detailTruncated, true);
      assert.equal(observation.structuredContent.estimatedCount, retainedObservationCount);
      assert.equal(observation.structuredContent.coverageTruncated, true);
      assert.equal(observation.structuredContent.totalKnown, false);
      const next = await call('debug_query', { runId, queryId: 'timeline.window', limit: 1, cursor: observation.structuredContent.nextCursor });
      assert.notEqual(next.structuredContent.rows[0].id, oversizedObservationId);
      const wrongScope = await call('debug_query', { runId, queryId: 'network.slowest', limit: 1, cursor: observation.structuredContent.nextCursor });
      assert.equal(wrongScope.structuredContent.error.code, 'INVALID_ARGUMENT');
      const wrongEncoding = await call('debug_query', { runId, queryId: 'timeline.window', limit: 1, cursor: observation.structuredContent.nextCursor + '=' });
      assert.equal(wrongEncoding.structuredContent.error.code, 'INVALID_ARGUMENT');

      const oversized = await call('debug_inspect', { runId, refId: oversizedObservationId });
      assert.equal(oversized.structuredContent.compactVersion, 'diagnostic-compact-v1');
      const metricPage = await call('debug_inspect', { runId, refId: oversizedObservationId, section: 'metrics' });
      assert.ok(metricPage.structuredContent.nextCursor);
      const wrongSection = await call('debug_inspect', { runId, refId: reportId, section: 'coverage', cursor: metricPage.structuredContent.nextCursor });
      assert.equal(wrongSection.structuredContent.error.code, 'INVALID_ARGUMENT');

      const report = await call('debug_inspect', { runId, refId: reportId });
      assert.equal(report.structuredContent.compactVersion, 'diagnostic-compact-v1');
      assert.equal(report.structuredContent.report.coverageTotals.unavailable, 81);
      assert.ok(report.structuredContent.report.coverage.some(row => row.sourceId === 'perfetto' && row.statuses.unavailable === 1));
      const resource = await client.readResource({ uri: 'debug://runs/' + runId + '/report' });
      assert.ok(byteSize(resource) <= limit);
      const resourceReport = JSON.parse(resource.contents[0].text);
      assert.equal(resourceReport.coverageTotals.unavailable, 81);
      assert.ok(resourceReport.coverage.some(row => row.sourceId === 'perfetto' && row.statuses.unavailable === 1));

      const graph = await call('debug_query', { runId, queryId: 'evidence.graph', parameters: { graphView: 'nodes', topK: 25 }, limit: 3 });
      assert.equal(graph.structuredContent.graphSummary.nodes, retainedObservationCount);
      assert.equal(graph.structuredContent.rows.length, 3);
      assert.equal(graph.structuredContent.totalKnown, false);

      stress = { rawEventCount, retainedObservationCount, rawArtifactSha256: rawArtifact.sha256, rawArtifactBytes: rawArtifact.bytes,
        timelineBytes: byteSize(observation), compactObservationBytes: byteSize(oversized), observationsMetricPageBytes: byteSize(metricPage),
        reportBytes: byteSize(report), reportResourceBytes: byteSize(resource), graphPageBytes: byteSize(graph), cursorScopeProtected: true, privateCanaryAbsent: true };
    }
    return { comparisons, stress };
  } finally {
    if (connected) await client.close();
    const target = await realpath(directory);
    if (dirname(target) === temp && basename(target).startsWith('ad-r9-compact-')) await rm(target, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = { schemaVersion: 1, node: process.version, os: process.platform, arch: process.arch, browser: 'not used' };
  try {
    Object.assign(result, await probeCompact({ includeStress: process.argv.includes('--stress') }));
    result.status = 'pass';
  } catch (error) {
    result.status = 'fail';
    result.failure = error.message;
    process.exitCode = 1;
  }
  const output = process.argv[2] !== '--stress' ? process.argv[2] : undefined;
  if (output) await writeFile(output, JSON.stringify(result, null, 2) + '\n');
  else process.stdout.write(JSON.stringify(result, null, 2) + '\n');
}
