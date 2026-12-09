import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { queryStaticHotPaths } from '../../packages/server/src/analysis/static-correlation.mjs';
import { buildStaticIndex } from '../../packages/server/src/build-static-index.mjs';
import { normalizeCpuProfile } from '../../packages/server/src/cpu-profile.mjs';
import { hashBytes } from '../../packages/server/src/evidence/index.mjs';
import { identifyBuild } from '../../packages/server/src/evidence/build-identity.mjs';
import { ArtifactStore } from '../../packages/server/src/storage/store.mjs';

const fixture = fileURLToPath(new URL('./fixture/', import.meta.url));
const file = 'workload.js';
const source = await readFile(join(fixture, file), 'utf8');
const oracleBytes = await readFile(new URL('./oracle.json', import.meta.url));
const oracle = JSON.parse(oracleBytes);
const revision = 'r13-fixture-v1';
const origin = 'http://127.0.0.1:8080';
const sourceSha256 = hashBytes(source);
const limits = { rows: 10, bytes: 24 * 1024 };

function timed(operation) {
  return async (...args) => {
    const start = performance.now();
    const value = await operation(...args);
    return { value, wallMs: performance.now() - start, rssAfterBytes: process.memoryUsage.rss() };
  };
}

function packet({ wallMs, rssAfterBytes }, runtime, rows) {
  const serialized = JSON.stringify({ runtime, rows });
  const bytes = Buffer.byteLength(serialized);
  assert.ok(rows.length <= limits.rows && bytes <= limits.bytes);
  return { wallMs, rssAfterBytes, bytes, lines: rows.map(row => row.line ?? row.location.start.line) };
}

function score(expected, observed) {
  const tp = expected.filter(line => observed.includes(line)).length;
  const fp = observed.filter(line => !expected.includes(line)).length;
  const fn = expected.length - tp;
  return { tp, fp, fn, precision: tp + fp ? tp / (tp + fp) : null, recall: expected.length ? tp / expected.length : null };
}

const build = await timed(buildStaticIndex)(fixture, { revision, origin });
const index = build.value;
const pin = identifyBuild(origin, { revision, assetManifestSha256: index.sourceManifestHash, staticIndexSha256: index.indexHash });
const artifactRoot = fileURLToPath(new URL('../../artifacts/R13/', import.meta.url));
await mkdir(artifactRoot, { recursive: true });
const storePath = await mkdtemp(join(artifactRoot, 'replay-'));
const store = await ArtifactStore.open(storePath);

try {
  const cases = [];
  for (const fixtureCase of oracle.cases) {
    const { functionName, entryLine, containment, executedSites } = fixtureCase;
    const { runId } = await store.beginRun({ captureMode: 'cpu', revision, buildPin: pin });
    const url = `${origin}/${file}`;
    const profile = {
      startTime: 1000, endTime: 33000,
      nodes: [
        { id: 1, callFrame: { functionName: '(root)', scriptId: '0', url: '', lineNumber: -1, columnNumber: -1 }, children: [2] },
        { id: 2, callFrame: { functionName, scriptId: '1', url, lineNumber: entryLine - 1, columnNumber: 0 } },
      ],
      samples: Array(31).fill(2), timeDeltas: Array(31).fill(1000),
    };
    const cpu = normalizeCpuProfile(runId, profile, {
      targetId: 'fixture', isolateId: 'fixture', origin, stable: true,
      scripts: new Map([['1', { url, scriptSha256: sourceSha256 }]]),
    });
    await store.finalizeRun(runId, {
      status: 'completed', cpuProfile: profile, durationMs: 32, evidence: { ...cpu, coverage: [cpu.coverage] },
      assertions: [{ id: 'fixture', kind: 'noPageErrors', status: 'pass' }],
      buildObservation: { start: pin.buildId, end: pin.buildId },
    });
    const manifest = await store.getRun(runId);
    const evidence = await store.getEvidence(runId);
    const runtime = evidence.observations.filter(row => row.data?.profileRole === 'function' && !row.data.special);
    const lexical = await timed(() => source.split('\n').flatMap((line, i) =>
      /\bnew\s+DOMPoint\b|\.(?:readPixels|multiply|set)\s*\(/u.test(line) ? [{ file, line: i + 1 }] : []))();
    const separate = await timed(() => index.files.flatMap(entry =>
      entry.findings.map(finding => ({ file: entry.file, rule: finding.rule, location: finding.location }))))();
    const joined = await timed(queryStaticHotPaths)(manifest, evidence, index, {
      limit: limits.rows, sourceMapDir: fixture, verifyProfile: () => store.cpuProfilePath(runId),
    });
    assert.equal(joined.value.coverageStatus, 'complete', JSON.stringify(joined.value.staticSummary));
    assert.equal(joined.value.nextCursor, undefined);
    assert.ok(joined.value.rows.every(row => row.precision === 'function-containment' && row.sourceAnchor));

    const arms = {
      lexical: packet(lexical, runtime, lexical.value),
      separate: packet(separate, runtime, separate.value),
      joined: packet(joined, runtime, joined.value.rows),
    };
    cases.push({
      functionName, runId, arms, coverage: joined.value.coverageStatus,
      relevance: Object.fromEntries(Object.entries(arms).map(([arm, packet]) =>
        [arm, score(executedSites, packet.lines)])),
      containment: score(containment, arms.joined.lines),
    });
  }

  console.log(JSON.stringify({
    node: process.version, storePath, limits, sourceSha256, buildId: pin.buildId, indexHash: index.indexHash,
    oracleSha256: hashBytes(oracleBytes), build: {
      wallMs: build.wallMs, rssAfterBytes: build.rssAfterBytes, bytes: Buffer.byteLength(JSON.stringify(index)),
    },
    staticScores: Object.fromEntries(['lexical', 'separate'].map(arm =>
      [arm, score(oracle.staticSites, cases[0].arms[arm].lines)])),
    cases,
  }, null, 2));
} finally {
  await store.close();
}
