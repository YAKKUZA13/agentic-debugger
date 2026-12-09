import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildEvidenceGraph, queryEvidenceGraph } from '../src/analysis/evidence-graph.mjs';
import { normalizeEvidence } from '../src/evidence/index.mjs';
import { importLegacySnapshot } from '../src/evidence/legacy.mjs';
import { planCapture } from '../src/analysis/planner.mjs';
import { evaluateFixtures, fixtureScope, graphStdioProbe } from '../../../research/R8/run.mjs';

test('C28/C35 and R8 replay eight immutable multi-source controls with expected graph and counterevidence', () => {
  const cases = evaluateFixtures();
  assert.equal(cases.length, 8);
  assert.equal(cases.reduce((total, item) => total + item.joined.matched, 0), 7);
  assert.ok(cases.every(item => item.joined.falseAssociations === 0 && item.singleSource.matched === 0));
});

test('graph rejects cross-run evidence and preserves exact original trace timestamps', () => {
  const fixture = { id: 'exact-native', clocks: [{ id: 'clock', known: true }],
    rows: [
      ['observation', 'task', 'chrome-trace', 10, 11, 'clock', 'target', 'document', 'thread'],
    ] };
  const entry = fixtureScope(fixture);
  const evidence = normalizeEvidence({ runId: entry.manifest.runId, observations: entry.observations,
    coverage: entry.coverage, clocks: entry.clocks });
  const graph = buildEvidenceGraph(entry.manifest, evidence);
  assert.deepEqual(graph.nodes[0].nativeWindow, { startNs: '10000000000000000000', endNs: '10000000000000001000' });
  assert.throws(() => buildEvidenceGraph({ ...entry.manifest, runId: 'different-run' }, evidence), { code: 'INVALID_ARGUMENT' });
});

test('graph work cap reports partial coverage and leaves scoped pages bounded', () => {
  const data = fixtureScope({ id: 'budget', clocks: [{ id: 'clock', known: true }], rows: [
    ...Array.from({ length: 205 }, (_, i) =>
      ['event-' + i, 'interaction', 'event-timing', 100, 160, 'clock', 'target', 'document', null, 30]),
    ...Array.from({ length: 500 }, (_, i) =>
      ['task-' + i, 'task', 'chrome-trace', 1, 2, 'clock', 'target', 'document', 'thread']),
  ] });
  const evidence = normalizeEvidence({ runId: data.manifest.runId, observations: data.observations, coverage: data.coverage, clocks: data.clocks });
  const answer = queryEvidenceGraph(data.manifest, evidence, { graphView: 'counterevidence' }, { limit: 1 });
  assert.equal(answer.graphSummary.checkedPairs, 100000);
  assert.equal(answer.graphSummary.limited, true);
  assert.equal(answer.coverageStatus, 'partial');
  assert.equal(answer.totalKnown, false);
  assert.equal(answer.rows.length, 1);
});

test('a real stdio graph query has an immutable per-view cursor', async () => {
  const result = await graphStdioProbe();
  assert.equal(result.cursorScoped, true);
  assert.equal(result.links, 3);
  assert.ok(result.pageBytes <= 32 * 1024);
});

test('application operation links require the adapter parent reference, independent of overlapping intervals', () => {
  const operation = { name: 'private operation label', state: 'completed', startedAt: 10, endedAt: 30,
    durationMs: 20, measurements: {}, spans: [] };
  const manifest = { runId: 'run-app-control', scenarioHash: 'app-control', status: 'completed' };
  const evidence = importLegacySnapshot(manifest.runId, {
    version: 1, app: { name: 'control' }, clock: { unit: 'ms', timeOrigin: null },
    operations: [{ ...operation, id: 'private-parent-id', spans: [{ name: 'private span label',
      state: 'completed', startedAt: 12, endedAt: 15, durationMs: 3 }] }, { ...operation, id: 'independent' }],
    signals: [], sources: {}, dropped: { operations: 0, spans: 0, measurements: 0, signals: 0 },
  }, { sourceId: 'webmcp-snapshot' });
  const span = evidence.observations.find(row => row.kind === 'app-span');
  const parent = evidence.observations.find(row => row.kind === 'app-operation' && row.data.originalOperationId === 'private-parent-id');
  const independent = evidence.observations.find(row => row.kind === 'app-operation' && row !== parent);
  const links = queryEvidenceGraph(manifest, evidence);
  assert.deepEqual(links.rows.map(row => [row.kind, row.status, ...row.evidenceRefs.map(ref => ref.observationId)]),
    [['contains-span', 'derived', parent.id, span.id]]);
  assert.equal(links.coverageStatus, 'partial');
  assert.doesNotMatch(JSON.stringify(links), /private/);
  const plan = planCapture({ focus: 'application' }, { entry: { manifest, evidence }, backends: {} });
  assert.equal(plan.passes.length, 0);
  const graphAction = plan.offline.find(row => row.queryId === 'evidence.graph');
  assert.equal(graphAction.graphHash, links.graphHash);
  assert.deepEqual(queryEvidenceGraph(manifest, evidence, graphAction.parameters).rows, links.rows);

  const ref = { artifactId: evidence.artifactId, observationId: parent.id };
  for (const change of [
    { sourceRefs: [] },
    { sourceRefs: [{ ...ref, observationId: independent.id }] },
    { sourceRefs: [ref, { ...ref, observationId: independent.id }] },
    { sourceRefs: [{ ...ref, artifactId: 'foreign-artifact' }] },
    { context: { ...span.context, documentId: 'foreign-document' } },
    { endMs: 500 },
  ]) {
    const input = normalizeEvidence({ ...evidence, observations: evidence.observations.map(row => row === span ? { ...span, ...change } : row) });
    assert.equal(queryEvidenceGraph(manifest, input).rows.length, 0);
    const counter = queryEvidenceGraph(manifest, input, { graphView: 'counterevidence', graphFocus: span.id });
    assert.deepEqual(counter.rows.map(row => row.reason), ['PARENT_UNVERIFIED']);
    const plan = planCapture({ focus: 'application' }, { entry: { manifest, evidence: input }, backends: { webmcp: { status: 'available' } } });
    assert.equal(plan.passes.length, 0);
    assert.equal(plan.missing.length, 1);
  }
});

test('20,000 normalized observations retain canonical bounded pages and private data stays out', t => {
  const fixture = fixtureScope({ id: 'observation-scale', clocks: [{ id: 'clock', known: true }],
    rows: Array.from({ length: 20_000 }, (_, i) =>
      ['task-' + i, 'task', 'chrome-trace', i, i + 1, 'clock', 'target', 'document', 'thread']),
  });
  const started = performance.now();
  const rssBefore = process.memoryUsage.rss();
  const input = normalizeEvidence({ ...fixture, runId: fixture.manifest.runId });
  const parameters = { graphView: 'nodes' };
  const first = queryEvidenceGraph(fixture.manifest, input, parameters, { limit: 1000 });
  const page = { limit: 1000, cursor: first.nextCursor };
  const second = queryEvidenceGraph(fixture.manifest, input, parameters, page);
  assert.deepEqual(queryEvidenceGraph(fixture.manifest, { ...input, observations: input.observations.toReversed() }, parameters, page), second);
  assert.throws(() => queryEvidenceGraph(fixture.manifest, input, { graphView: 'links' }, page), { code: 'INVALID_ARGUMENT' });
  assert.equal(first.graphSummary.nodes, 20_000);
  assert.equal(first.totalKnown, false);
  assert.equal(second.rows.some(row => first.rows.some(previous => previous.id === row.id)), false);
  const bytes = Math.max(...[first, second].map(value => Buffer.byteLength(JSON.stringify(value))));
  assert.ok(bytes <= 32 * 1024);
  t.diagnostic(JSON.stringify({ observations: 20_000, wallMs: performance.now() - started, maxPageBytes: bytes,
    rssBefore, rssAfter: process.memoryUsage.rss() }));
});
