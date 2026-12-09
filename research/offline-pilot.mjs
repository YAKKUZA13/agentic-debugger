import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { arch, cpus, platform, release } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { importOperationReport } from '../examples/operation-report.mjs';
import { analyze, queryEvidence } from '../packages/server/src/analysis/index.mjs';
import { canonicalJson, hashBytes, semanticHash, validatePersistedEvidence } from '../packages/server/src/evidence/index.mjs';
import { importLegacySnapshot } from '../packages/server/src/evidence/legacy.mjs';

const { values } = parseArgs({
  options: {
    probe: { type: 'string', multiple: true, default: [] },
    'app-probe': { type: 'string' },
    output: { type: 'string', default: 'artifacts/research/offline-pilot.json' },
  },
});
const repetitions = 5;
const warmupPerVariant = 2;
const variants = [
  { id: 'C', options: { rulesEnabled: false } },
  { id: 'D', options: { rulesEnabled: true } },
];

const legacyRubric = [
  { id: 'P2-worker', expected: ['application.long-operation'], forbidden: ['responsiveness.long-main-task'], outputStatus: 'measured' },
  { id: 'P2-cancelled', expected: [], forbidden: ['application.long-operation'], outputStatus: 'unavailable' },
  { id: 'P2-sync', expected: ['application.long-operation'], forbidden: ['responsiveness.long-main-task'], outputStatus: 'not-applicable' },
];
const probeRubric = {
  catalog: { id: 'catalog-ordinary', expected: [], forbidden: [] },
  queued: {
    id: 'C04-queued-input',
    expected: ['responsiveness.input-delay-dominant', 'responsiveness.long-main-task', 'responsiveness.main-thread-overlap'],
    forbidden: [],
  },
};

async function loadCases() {
  const fixture = new URL('../test/fixtures/operation-reports.json', import.meta.url);
  const fixtureBytes = await readFile(fixture);
  const cases = JSON.parse(fixtureBytes).reports.map((record, index) => {
    const rubric = legacyRubric[index];
    const run = { runId: `run-${rubric.id}`, status: record.outcome };
    const imported = importOperationReport(record);
    const evidence = importLegacySnapshot(run.runId, imported.snapshot, imported);
    const operations = queryEvidence(evidence, 'app.operations').rows;
    return {
      rubric, run, evidence, evidenceSha256: semanticHash(evidence),
      provenance: { kind: 'synthetic-legacy-fixture', file: 'test/fixtures/operation-reports.json', sha256: hashBytes(fixtureBytes), reportIndex: index },
      functionalControl: operations.length === 1 && operations[0].metrics['worker.output'].status === rubric.outputStatus,
      applicationOnly: operations[0]?.metrics ?? {},
    };
  });
  for (const raw of values.probe) {
    const path = resolve(raw);
    const rawMetadata = await readFile(join(path, 'probe.json'));
    const rawEvidence = await readFile(join(path, 'evidence.json'));
    const probe = JSON.parse(rawMetadata);
    const evidence = validatePersistedEvidence(JSON.parse(rawEvidence));
    const rubric = probeRubric[probe.variant];
    assert.ok(rubric && probe.run?.runId === evidence.runId, 'Provide a catalog or queued browser-perfetto probe');
    assert.ok(!cases.some(item => item.rubric.id === rubric.id), 'Provide at most one probe for each control case');
    const trace = await readFile(join(path, 'trace.json.gz'));
    assert.equal(hashBytes(trace), probe.trace.sha256, 'The captured trace changed after the probe');
    cases.push({
      rubric, run: probe.run, evidence, evidenceSha256: semanticHash(evidence),
      provenance: { kind: 'observed-local-chrome-perfetto', directory: basename(path),
        metadataSha256: hashBytes(rawMetadata), rawEvidenceSha256: hashBytes(rawEvidence),
        trace: probe.trace, browser: probe.browser.browserVersion, perfetto: probe.perfetto },
      functionalControl: probe.assertions.length > 0 && probe.assertions.every(assertion => assertion.status === 'pass'),
      nativeImports: probe.imports,
    });
  }
  return cases;
}

async function appEvidencePilot(path) {
  if (!path) return { status: 'not-run', reason: 'Provide a real allowlisted WebMCP probe' };
  const folder = resolve(path);
  const probe = JSON.parse(await readFile(join(folder, 'probe.json'), 'utf8'));
  const raw = await readFile(join(folder, 'evidence.json'));
  const full = validatePersistedEvidence(JSON.parse(raw));
  assert.equal(probe.variant, 'webmcp');
  assert.equal(probe.run?.runId, full.runId);
  const browser = validatePersistedEvidence({
    ...full,
    observations: full.observations.filter(item => item.sourceId !== 'webmcp-snapshot'),
    coverage: full.coverage.filter(entry => entry.sourceId !== 'webmcp-snapshot'),
    clocks: full.clocks.filter(clock => clock.clockId !== 'webmcp-monotonic'),
  });
  const app = queryEvidence(full, 'app.operations');
  assert.ok(app.rows.length > 0);
  const matched = analyze(probe.run, full);
  const ablated = analyze(probe.run, browser);
  const select = report => report.findings.map(item => ({ ruleId: item.ruleId, assessment: item.assessment }));
  return {
    status: 'succeeded',
    dataset: 'offline source ablation on one instrumented catalog capture',
    probeDirectory: basename(folder), rawEvidenceSha256: hashBytes(raw), traceSha256: probe.trace.sha256,
    appCoverage: app.coverageStatus, browserOnlyCoverage: queryEvidence(browser, 'app.operations').coverageStatus,
    identicalBrowserMetrics: semanticHash(matched.metrics) === semanticHash(ablated.metrics),
    browserOnlyFindings: select(ablated), findingsWithAppEvidence: select(matched),
    appEvidence: full.observations.filter(item => item.sourceId === 'webmcp-snapshot')
      .map(({ kind, metrics }) => ({ kind, metrics })).slice(0, 20),
    originalRunFunctionalPassed: probe.assertions.every(assertion => assertion.status === 'pass'),
  };
}

function audit(report, evidence, rubric) {
  const knownIds = new Set(evidence.observations.map(item => item.id));
  const found = new Set(report.findings.map(item => item.ruleId));
  return {
    expectedEmitted: rubric.expected.filter(rule => found.has(rule)),
    expectedAbsent: rubric.expected.filter(rule => !found.has(rule)),
    forbiddenEmitted: rubric.forbidden.filter(rule => found.has(rule)),
    unresolvedReferences: report.findings.flatMap(item => item.evidence)
      .filter(ref => ref.artifactId !== evidence.artifactId || !knownIds.has(ref.observationId)).length,
    unsupportedVerifiedClaims: report.findings.filter(item => item.assessment === 'verified' && !item.verificationId).length,
  };
}

const median = values => values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)];
const records = [];
for (const specimen of await loadCases()) {
  const { rubric, run, evidence, evidenceSha256, provenance, functionalControl, applicationOnly, nativeImports } = specimen;
  for (const variant of variants) {
    for (let iteration = 0; iteration < warmupPerVariant; iteration++) analyze(run, evidence, variant.options);
  }
  const attempts = Object.fromEntries(variants.map(({ id }) => [id, []]));
  for (let repetition = 0; repetition < repetitions; repetition++) {
    const ordered = repetition % 2 ? [...variants].reverse() : variants;
    for (const variant of ordered) {
      const start = performance.now();
      try {
        const report = analyze(run, evidence, variant.options);
        const elapsedMs = performance.now() - start;
        attempts[variant.id].push({
          repetition, elapsedMs, status: 'succeeded', semanticHash: report.semanticHash,
          metricsHash: semanticHash(report.metrics), responseBytes: Buffer.byteLength(canonicalJson(report)),
          observations: evidence.observations.length, reportStatus: report.status, findings: report.findings.length,
          ...audit(report, evidence, rubric),
        });
      } catch (error) {
        attempts[variant.id].push({
          repetition, status: 'failed', elapsedMs: performance.now() - start,
          errorCode: /^[A-Z_]{1,48}$/.test(error.code) ? error.code : 'ANALYSIS_FAILED',
        });
      }
    }
  }
  const summary = Object.fromEntries(Object.entries(attempts).map(([id, trials]) => {
    const succeeded = trials.filter(item => item.status === 'succeeded');
    return [id, {
      attempted: trials.length, succeeded: succeeded.length,
      elapsedMedianMs: succeeded.length ? median(succeeded.map(item => item.elapsedMs)) : null,
      responseMedianBytes: succeeded.length ? median(succeeded.map(item => item.responseBytes)) : null,
      distinctSemanticHashes: new Set(succeeded.map(item => item.semanticHash)).size,
    }];
  }));
  records.push({
    caseId: rubric.id, evidenceSha256, evidenceBytes: Buffer.byteLength(canonicalJson(evidence)),
    provenance, functionalControl, applicationOnly, nativeImports, rubric, attempts, summary,
    sameMeasuredMetrics: new Set(Object.values(attempts).flat().map(item => item.metricsHash).filter(Boolean)).size === 1,
  });
}

const output = resolve(values.output);
await mkdir(dirname(output), { recursive: true });
const failed = records.flatMap(record => Object.values(record.attempts).flat()).filter(item => item.status === 'failed').length;
const unmetRules = records.filter(record => !record.functionalControl || !record.sameMeasuredMetrics ||
  record.summary.D.distinctSemanticHashes !== 1 || record.summary.C.distinctSemanticHashes !== 1 ||
  record.attempts.D.some(attempt => attempt.status !== 'succeeded' || attempt.expectedAbsent.length ||
    attempt.forbiddenEmitted.length || attempt.unresolvedReferences || attempt.unsupportedVerifiedClaims));
const results = {
  schemaVersion: 1,
  environment: { node: process.version, os: platform(), release: release(), arch: arch(), cpu: cpus()[0]?.model },
  protocol: {
    repetitions, warmupPerVariant, order: 'alternating C/D and D/C',
    measuredTime: 'in-process deterministic analyzer wall time, excludes fixture loading and report serialization',
    responseBytes: 'canonical report UTF-8 bytes, excludes transport and model context',
    variantC: 'unified measurements and coverage with rule evaluation disabled',
    variantD: 'same normalized evidence with deterministic rules and evidence references enabled',
    expectedRuleAudit: 'classification and reference regression check, not a measure of model diagnostic quality',
  },
  wireAndModels: { upstreamA: 'not-run', upstreamB: 'not-run', liveAgent: 'not-run', tokenUsage: 'not-measured' },
  appEvidencePilot: await appEvidencePilot(values['app-probe']),
  failed, acceptanceFailed: unmetRules.map(record => record.caseId),
  records,
};
await writeFile(output, `${JSON.stringify(results, null, 2)}\n`);
console.log(JSON.stringify({ output: relative(process.cwd(), output), cases: records.length, failed, acceptanceFailed: results.acceptanceFailed }));
if (failed || unmetRules.length) process.exitCode = 1;
