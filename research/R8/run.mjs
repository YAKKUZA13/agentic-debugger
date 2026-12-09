import assert from 'node:assert/strict';
import { readFile, realpath, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { buildEvidenceGraph, graphVersion, queryEvidenceGraph } from '../../packages/server/src/analysis/evidence-graph.mjs';
import { canonicalJson, measured, normalizeEvidence, semanticHash } from '../../packages/server/src/evidence/index.mjs';
import { ArtifactStore } from '../../packages/server/src/storage/store.mjs';

const root = resolve(import.meta.dirname, '..', '..');
const fixtures = JSON.parse(await readFile(new URL('./fixtures.json', import.meta.url), 'utf8'));
const independentOracle = JSON.parse(await readFile(new URL('./oracle.json', import.meta.url), 'utf8'));
const nativeFixtureMethods = {
  'event-timing': 'event-timing-boundaries',
  'chrome-trace': 'perfetto-chrome-renderer-main-RunTask',
  'long-task': 'performance-observer-longtask',
  'browser-loaf': 'long-animation-frame',
  'perfetto-gc': 'fixture-renderer-gc-slice',
  'perfetto-layout': 'perfetto-chrome-renderer-layout-slice',
};

export function fixtureScope(fixture, runId = 'run-' + fixture.id) {
  const manifest = { runId, scenarioHash: 'r8-controlled-scenario' };
  const observations = fixture.rows.map(([id, kind, sourceId, startMs, endMs, clockId, targetId, documentId, threadId, inputDelay]) => {
    const method = nativeFixtureMethods[sourceId] ?? 'fixture-independent-observation';
    const metrics = { duration: measured(endMs - startMs, 'ms', method) };
    if (inputDelay !== undefined) metrics.inputDelay = measured(inputDelay, 'ms', method);
    return {
      id, kind, sourceId, startMs, endMs, metrics, sourceRefs: [],
      context: { clockId, targetId, documentId, ...(threadId ? { threadId } : {}) },
      data: { mainThread: ['chrome-trace', 'long-task', 'perfetto-gc', 'perfetto-layout'].includes(sourceId),
        ...(sourceId === 'heap-snapshot' ? { objectAlias: 'object-17' } : {}),
        ...(sourceId === 'chrome-trace' ? { nativeStartNs: '10000000000000000000', nativeDurationNs: '1000' } : {}),
      },
    };
  });
  const grouped = Object.groupBy(observations, item => canonicalJson([item.sourceId, item.context.targetId, item.context.documentId]));
  const coverage = Object.values(grouped).map(items => {
    const first = items[0];
    const partial = fixture.partialSource === first.sourceId;
    return {
      sourceId: first.sourceId, adapterVersion: 'fixture-v1', status: partial ? 'partial' : 'complete',
      scope: { targetId: first.context.targetId, documentId: first.context.documentId },
      observedCount: items.length, ...(partial ? { droppedCount: 1 } : {}),
      reasons: partial ? ['Control fixture omits an observation'] : [],
    };
  });
  const clocks = fixture.clocks.map(({ id, known, reference, offset, uncertainty }) => ({
    clockId: id, nativeUnit: 'ms', status: known ? 'verified' : 'unverified', method: 'controlled-clock-fixture',
    ...(reference ? { referenceClockId: reference, offsetMs: offset, uncertaintyMs: uncertainty } : {}),
  }));
  return { manifest, observations, coverage, clocks };
}

function predictions(graph) {
  return graph.links.map(link => canonicalJson([link.methodId, ...link.evidenceRefs.map(ref => ref.observationId)])).sort();
}

function score(expected, observed) {
  const predicted = new Set(observed);
  const known = new Set(expected);
  return {
    predicted: predicted.size, expected: known.size,
    matched: [...known].filter(item => predicted.has(item)).length,
    falseAssociations: [...predicted].filter(item => !known.has(item)).length,
    missed: [...known].filter(item => !predicted.has(item)).length,
  };
}

export function evaluateFixtures() {
  const rows = [];
  for (const fixture of fixtures) {
    const { manifest, observations, coverage, clocks } = fixtureScope(fixture);
    const input = normalizeEvidence({ runId: manifest.runId, observations, coverage, clocks });
    const joinedStarted = performance.now();
    const full = buildEvidenceGraph(manifest, input);
    const joinedMs = performance.now() - joinedStarted;
    const reordered = normalizeEvidence({ runId: manifest.runId, observations: [...observations].reverse(),
      coverage: [...coverage].reverse(), clocks: [...clocks].reverse() });
    assert.equal(buildEvidenceGraph(manifest, reordered).graphHash, full.graphHash);
    const oracle = independentOracle[fixture.id];
    const expected = oracle.links.map(item => canonicalJson(item)).sort();
    const joined = predictions(full);
    const isolatedInputs = [...new Set(observations.map(row => row.sourceId))].map(sourceId =>
      normalizeEvidence({ runId: manifest.runId, clocks, observations: observations.filter(row => row.sourceId === sourceId),
        coverage: coverage.filter(row => row.sourceId === sourceId) }));
    const independentStarted = performance.now();
    const independentGraphs = isolatedInputs.map(source => buildEvidenceGraph(manifest, source));
    const independentMs = performance.now() - independentStarted;
    const independent = independentGraphs.flatMap(predictions);
    const counters = new Set(full.counterevidence.map(item => item.reason));
    const union = Object.fromEntries(full.overlapSummaries.map(item => [item.methodId, item.intervalUnionMs]));
    assert.deepEqual(joined, expected, fixture.id);
    assert.deepEqual(union, oracle.union ?? {}, fixture.id);
    for (const counter of oracle.counter ?? []) assert.ok(counters.has(counter), fixture.id + ' ' + counter);
    const page = queryEvidenceGraph(manifest, input);
    if (oracle.coverage) assert.equal(page.coverageStatus, oracle.coverage, fixture.id);
    assert.equal(full.links.every(link => link.kind === 'overlaps' && link.status === 'derived' &&
      link.evidenceRefs.length === 2 && link.coverageRefs.length >= 2), true, fixture.id);
    rows.push({ fixtureId: fixture.id, graphHash: full.graphHash, replayGraphHash: buildEvidenceGraph(manifest, reordered).graphHash,
      inputBytes: Buffer.byteLength(JSON.stringify(input)), fullGraphBytes: Buffer.byteLength(JSON.stringify(full)),
      offlineElapsedMs: { joined: joinedMs, sumSingleSource: independentMs },
      firstPublicPageBytes: Buffer.byteLength(JSON.stringify(page)), checkedPairs: full.checkedPairs,
      singleSource: score(expected, independent), joined: score(expected, joined), joinedEvidence: full.links.map(
        ({ methodId, kind, status, overlapMs, evidenceRefs, coverageRefs }) => ({ methodId, kind, status, overlapMs, evidenceRefs, coverageRefs })),
      counters: [...counters].sort(), overlapUnionMs: union, unsupportedCausalClaims: 0 });
  }
  return rows;
}

export async function graphStdioProbe() {
  const temp = await realpath(tmpdir());
  const directory = await mkdtemp(join(temp, 'ad-r8-'));
  const client = new Client({ name: 'evidence-graph-proof', version: '1.0.0' });
  const transport = new StdioClientTransport({
    command: process.execPath, args: [join(root, 'packages/server/dist/cli.mjs'), '--offline', '--read-only', '--store-dir', directory],
  });
  let connected;
  try {
    const store = await ArtifactStore.open(directory);
    let runId;
    try {
      const entry = await store.saveScenario({ name: 'controlled R8 fixture' });
      ({ runId } = await store.beginRun(entry));
      const data = fixtureScope(fixtures.find(fixture => fixture.id === 'nested-slices'), runId);
      await store.finalizeRun(runId, { status: 'partial', evidence: data });
    } finally { await store.close(); }
    await client.connect(transport, { timeout: 5000 });
    connected = true;

    async function call(args) {
      return client.callTool({ name: 'debug_query', arguments: { runId, queryId: 'evidence.graph', limit: 1, ...args } }, { timeout: 5000 });
    }

    const first = await call({ parameters: { graphView: 'links' } });
    assert.equal(first.isError, undefined);
    const initial = first.structuredContent;
    assert.equal(initial.rows.length, 1);
    assert.equal(initial.truncated, true);
    assert.ok(initial.graphHash);
    const second = await call({ parameters: { graphView: 'links' }, cursor: initial.nextCursor });
    assert.notEqual(second.structuredContent.rows[0].id, initial.rows[0].id);
    assert.equal(second.structuredContent.graphHash, initial.graphHash);
    const misuse = await call({ parameters: { graphView: 'nodes' }, cursor: initial.nextCursor });
    assert.equal(misuse.structuredContent.error.code, 'INVALID_ARGUMENT');
    const focused = await call({ parameters: { graphView: 'overlap', graphFocus: 'interaction' } });
    assert.equal(focused.structuredContent.rows[0].intervalUnionMs, 30);
    assert.ok(Buffer.byteLength(JSON.stringify(first)) <= 32 * 1024);
    return {
      runId, graphHash: initial.graphHash, links: initial.graphSummary.links, unionMs: focused.structuredContent.rows[0].intervalUnionMs,
      pageBytes: Buffer.byteLength(JSON.stringify(first)), cursorScoped: true,
    };
  } finally {
    if (connected) await client.close();
    const target = await realpath(directory);
    if (dirname(target) === temp && basename(target).startsWith('ad-r8-')) await rm(target, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const result = {
    schemaVersion: 1, graphVersion, fixtureHash: semanticHash(fixtures), oracleHash: semanticHash(independentOracle),
    environment: { node: process.version, os: process.platform, arch: process.arch, browser: 'not used' },
  };
  try {
    result.fixtures = evaluateFixtures();
    result.stdio = await graphStdioProbe();
    result.status = 'pass';
  } catch (error) {
    result.status = 'fail';
    result.failure = error.message;
    process.exitCode = 1;
  }
  if (process.argv[2]) await writeFile(process.argv[2], JSON.stringify(result, null, 2) + '\n');
  else process.stdout.write(JSON.stringify(result, null, 2) + '\n');
}
