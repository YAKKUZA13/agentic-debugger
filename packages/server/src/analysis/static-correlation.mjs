import { buildBindingSchema, buildTrust } from '../evidence/build-identity.mjs';
import { cpuArtifactId, cpuSource } from '../cpu-profile.mjs';
import { codepointCompare, evidenceError, semanticHash } from '../evidence/index.mjs';
import { resolveOriginalLocation } from '../evidence/source-maps.mjs';
import { comparePosition, owningFunction } from '../static-index.mjs';
import { assessRunMetrics } from './comparison.mjs';
import { createProfileSymbolResolver } from './profile-symbols.mjs';
import { pageEvidenceRows } from './query-page.mjs';

export const staticHotPathsQuery = 'static.hotPaths';
const sourceVersion = 'static-cpu-correlation-v2';
const minSelfMs = 5;
const minSelfSharePercent = 1;

async function correlateFrame(observation, files, sourceMapDir, webRoot, checked, origin) {
  const data = observation.data;
  if (!data.generatedPath || !Number.isSafeInteger(data.generatedLine) || data.generatedLine < 1 ||
      !Number.isSafeInteger(data.generatedColumn) || data.generatedColumn < 0) return { reason: 'GENERATED_LOCATION_UNAVAILABLE' };
  if (!data.scriptSha256) return { reason: 'SCRIPT_IDENTITY_UNAVAILABLE' };
  const generatedPath = webRoot ? `${webRoot}/${data.generatedPath}` : data.generatedPath;
  const generated = files.get(generatedPath);
  if (!generated) return { reason: 'GENERATED_FILE_NOT_INDEXED' };
  if (data.scriptSha256 !== generated.sha256) return { reason: 'GENERATED_HASH_MISMATCH' };
  const generatedLocation = { path: generatedPath, line: data.generatedLine, column: data.generatedColumn,
    sha256: generated.sha256 };
  let entry = generated;
  let position = { line: data.generatedLine, column: data.generatedColumn + 1 };
  let sourceMapHash;
  let sourceAnchor;
  if (checked) {
    const match = await checked({ url: origin + '/' + data.generatedPath,
      lineNumber: data.generatedLine - 1, columnNumber: data.generatedColumn }, { ...data, path: data.generatedPath });
    if (match.status !== 'resolved') return { reason: 'CHECKED_LOCATION_' + match.status.toUpperCase() };
    entry = files.get(match.mapped.path);
    position = { line: match.mapped.line, column: match.mapped.column + 1 };
    sourceMapHash = match.mapSha256;
    sourceAnchor = match.anchor;
  } else if (data.expectsSourceMap || generated.mapSha256) {
    if (!sourceMapDir || !data.localSourceMap || !generated.mapSha256) return { reason: 'SOURCE_MAP_UNVERIFIED' };
    const mapped = await resolveOriginalLocation(sourceMapDir, { ...data, generatedPath }, { expectedMapSha256: generated.mapSha256 });
    if (mapped.status !== 'mapped') return { reason: 'SOURCE_MAP_UNVERIFIED' };
    entry = files.get(mapped.original.source);
    if (!entry || entry.sha256 !== mapped.originalSha256) return { reason: 'ORIGINAL_SOURCE_NOT_INDEXED' };
    position = { line: mapped.original.line, column: mapped.original.column + 1 };
    sourceMapHash = mapped.mapSha256;
  }
  const owner = owningFunction(entry, position);
  if (!owner) return { reason: 'FUNCTION_SPAN_UNRESOLVED' };
  const findings = entry.findings.filter(item => item.functionIndex === owner.index);
  if (!findings.length) return { reason: 'NO_STATIC_CANDIDATES' };
  return { entry, owner, findings, sourceMapHash, sourceAnchor, generatedLocation,
    sourcePosition: { line: position.line, column: position.column - 1 } };
}

export async function queryStaticHotPaths(manifest, evidence, index, options = {}) {
  const { parameters = {}, limit = 50, cursor, sourceMapDir, verifyProfile } = options;
  if (Object.keys(parameters).some(key => !['topK', 'threadId', 'symbolize'].includes(key)) ||
      !Number.isInteger(limit) || limit < 1 || limit > 1000 || (parameters.topK !== undefined &&
        (!Number.isInteger(parameters.topK) || parameters.topK < 1 || parameters.topK > 1000))) {
    throw evidenceError('INVALID_ARGUMENT', 'Static correlation supports topK and threadId over the full native CPU window');
  }
  const coverage = evidence.coverage.filter(item => item.sourceId === cpuSource);
  const publicCoverage = coverage.map(({ sourceId, adapterVersion, status, scope, interval, observedCount, droppedCount }) =>
    ({ sourceId, adapterVersion, status, scope, interval, observedCount, droppedCount }));
  const summary = {
    ...(index && { indexHash: index.indexHash, sourceManifestHash: index.sourceManifestHash,
      staticCandidates: index.files.reduce((sum, entry) => sum + entry.findings.length, 0), skippedFiles: index.skipped }),
    correlatedCandidates: 0, filters: { minSelfMs, minSelfSharePercent }, excludedFrames: {},
  };
  const rows = [];
  function finish(coverageStatus) {
    const selected = rows.slice(0, parameters.topK ?? 1000);
    const header = { staticSummary: summary, totalKnown: coverageStatus === 'complete' && selected.length === rows.length,
      limitations: ['Sampled self time covers the main renderer isolate. A match locates a static candidate in a sampled function.'] };
    const scope = semanticHash([manifest.runId, evidence.artifactId, sourceVersion, parameters, publicCoverage, header, selected]);
    return pageEvidenceRows({ queryId: staticHotPathsQuery, sourceVersion, coverage: publicCoverage, coverageStatus, header,
      rows: selected, scope, cursor, limit });
  }
  function noResult(reason, status = 'unavailable') {
    summary.reason = reason;
    return finish(status);
  }
  if (!index) return noResult('STATIC_INDEX_DISABLED');
  if (parameters.symbolize && !manifest.buildBinding) return noResult('STATIC_BUILD_SCOPE_MISMATCH');
  if (manifest.buildBinding && (!buildBindingSchema.safeParse(manifest.buildBinding).success ||
      buildTrust(manifest.buildBinding) !== 'verified' ||
      manifest.buildBinding.pin.descriptor.revision !== index.revision ||
      manifest.buildBinding.pin.descriptor.staticIndexSha256 !== index.indexHash ||
      manifest.buildBinding.pin.origin !== index.origin)) return noResult('STATIC_BUILD_SCOPE_MISMATCH');
  if (evidence.runId !== manifest.runId) return noResult('CPU_EVIDENCE_RUN_MISMATCH');
  if (!manifest.revision) return noResult('RUN_REVISION_MISSING');
  if (manifest.revision !== index.revision) return noResult('REVISION_MISMATCH');
  if (manifest.captureMode !== 'cpu' || !coverage.length) return noResult('CPU_PROFILE_UNAVAILABLE');
  const metric = assessRunMetrics({ manifest, evidence }, ['cpu.sample.weight'])['cpu.sample.weight'];
  if (metric.eligibility !== 'eligible') {
    return noResult(metric.reasons[0], metric.eligibility === 'partial-estimate' ? 'partial' : 'unavailable');
  }
  if (parameters.threadId && metric.scope.threadId !== parameters.threadId) return noResult('CPU_THREAD_MISMATCH');
  const [profile] = coverage;
  if (!profile.limits?.staticOriginHash) return noResult('SCRIPT_IDENTITY_CAPTURE_UNAVAILABLE');
  if (profile.limits.staticOriginHash !== semanticHash(index.origin)) return noResult('ORIGIN_MISMATCH');
  if (metric.value <= 0) return noResult('NO_APPLICATION_CPU_SAMPLES');
  try { await verifyProfile(); }
  catch (error) {
    if (['ARTIFACT_NOT_FOUND', 'UNSAFE_ARTIFACT', 'ENOENT'].includes(error.code)) return noResult('CPU_ARTIFACT_UNVERIFIED');
    throw error;
  }

  summary.window = { ...metric.scope, ...profile.interval, windowId: metric.windowId,
    nonPseudoSelfMs: metric.value, nativeSamples: metric.sampleCount };
  const files = new Map(index.files.map(entry => [entry.file, entry]));
  const checked = manifest.buildBinding && createProfileSymbolResolver({ binding: manifest.buildBinding, index, sourceMapDir, allowDirect: true });
  const correlated = new Map();
  const functions = evidence.observations.filter(item => item.sourceId === cpuSource && item.data?.profileRole === 'function' &&
    !item.data.special && item.metrics.selfWeight.value > 0)
    .sort((a, b) => b.metrics.selfWeight.value - a.metrics.selfWeight.value || codepointCompare(a.id, b.id));
  const rawId = cpuArtifactId(manifest.runId);
  let uncertain = false;
  for (const observation of functions) {
    const selfMs = observation.metrics.selfWeight.value;
    const selfSharePercent = selfMs / metric.value * 100;
    const match = !observation.sourceRefs.some(ref => ref.artifactId === rawId) ? { reason: 'CPU_PROFILE_REF_MISMATCH' } :
      selfMs < minSelfMs || selfSharePercent < minSelfSharePercent ? { reason: 'BELOW_HOT_THRESHOLD' } :
      await correlateFrame(observation, files, sourceMapDir, index.webRoot, checked, index.origin);
    if (match.reason) {
      summary.excludedFrames[match.reason] = (summary.excludedFrames[match.reason] ?? 0) + 1;
      if (!['BELOW_HOT_THRESHOLD', 'NO_STATIC_CANDIDATES'].includes(match.reason)) uncertain = true;
      continue;
    }
    const { entry, owner, findings, sourceMapHash, sourceAnchor, generatedLocation, sourcePosition } = match;
    for (const finding of findings) {
      const staticId = 'static-' + semanticHash([index.indexHash, entry.file, finding]);
      if ((correlated.get(staticId)?.runtime.selfMs ?? 0) >= selfMs) continue;
      correlated.set(staticId, { staticId, rule: finding.rule, file: entry.file, location: finding.location, function: owner.span,
        relationKind: 'sampled-function-contains-candidate', precision: 'function-containment',
        generatedLocation, sourcePosition, sourceSha256: entry.sha256, ...(sourceMapHash && { sourceMapHash }), ...(sourceAnchor && { sourceAnchor }),
        runtime: { windowId: metric.windowId, selfMs, selfSharePercent, selfSamples: observation.metrics.selfSamples.value },
        evidenceRefs: [{ artifactId: evidence.artifactId, observationId: observation.id }] });
    }
  }
  summary.correlatedCandidates = correlated.size;
  summary.unmatchedCandidates = summary.staticCandidates - correlated.size;
  for (const row of correlated.values()) rows.push(row);
  rows.sort((a, b) => b.runtime.selfMs - a.runtime.selfMs || codepointCompare(a.file, b.file) ||
    comparePosition(a.location.start, b.location.start) || codepointCompare(a.rule, b.rule) ||
    codepointCompare(a.staticId, b.staticId));
  return finish(uncertain || Object.values(index.skipped).some(Boolean) ? 'partial' : 'complete');
}
