import { buildBindingSchema, buildTrust } from '../evidence/build-identity.mjs';
import { codepointCompare, evidenceError, semanticHash } from '../evidence/index.mjs';
import { resolveOriginalLocation } from '../evidence/source-maps.mjs';
import { cpuSource, framePath } from '../cpu-profile.mjs';
import { owningFunction, staticPath } from '../static-index.mjs';
import { pageEvidenceRows } from './query-page.mjs';

export const symbolVersion = 'checked-profile-symbols-v1';
const maxChecks = 128;
const maxRefs = 4;
const rank = (a, b) => b.selfWeight - a.selfWeight || b.inclusiveWeight - a.inclusiveWeight || codepointCompare(a.id, b.id);

export function createProfileSymbolResolver({ binding, index, sourceMapDir, signal, allowDirect = false }) {
  const valid = buildBindingSchema.safeParse(binding);
  const trust = valid.success ? buildTrust(valid.data) : 'unverified';
  const pin = valid.data?.pin;
  const files = new Map(index?.files.map(entry => [entry.file, entry]));
  const cache = new Map();
  const maps = new Map();
  const bytes = new Map();
  return async (frame, script) => {
    signal?.throwIfAborted();
    const servedPath = pin && framePath(frame, pin.origin);
    const path = servedPath && (index?.webRoot ? index.webRoot + '/' + servedPath : servedPath);
    const entry = files.get(path);
    const generated = frame.lineNumber >= 0 && frame.columnNumber >= 0
      ? { ...(entry && staticPath(path) && { path }), line: frame.lineNumber + 1, column: frame.columnNumber } : undefined;
    const result = (status, reason) => ({ status, reason, ...(generated && { generated }) });
    if (trust === 'mismatch') return result('stale', 'CAPTURE_BUILD_MISMATCH');
    if (!sourceMapDir || !index) return result('denied', 'LOCAL_SYMBOLIZATION_DISABLED');
    if (trust !== 'verified') return result('unmapped', 'CAPTURE_BUILD_UNVERIFIED');
    if (index.indexHash !== pin.descriptor.staticIndexSha256 || index.origin !== pin.origin ||
        index.revision !== pin.descriptor.revision) return result('stale', 'INDEX_BUILD_MISMATCH');
    if (!generated || !staticPath(path)) return result(frame.url ? 'denied' : 'unmapped', 'GENERATED_LOCATION_UNAVAILABLE');
    if (!entry) return result('unmapped', 'GENERATED_FILE_NOT_INDEXED');
    if (!script || script.path !== servedPath) return result('unmapped', 'SCRIPT_IDENTITY_UNAVAILABLE');
    if (script.scriptSha256 !== entry.sha256) return result('stale', 'GENERATED_HASH_MISMATCH');
    const direct = allowDirect && !entry.mapSha256 && !script.expectsSourceMap;
    if (!direct && !entry.mapSha256) return result('unmapped', 'SOURCE_MAP_UNAVAILABLE');
    if (!direct && !script.localSourceMap) return result('denied', 'SOURCE_MAP_NOT_APPROVED');

    const key = semanticHash(generated);
    if (!cache.has(key)) {
      if (cache.size >= maxChecks) return result('unmapped', 'SYMBOL_CHECK_BUDGET');
      const mapped = await resolveOriginalLocation(sourceMapDir, {
        generatedPath: path, generatedLine: generated.line, generatedColumn: generated.column,
      }, { expectedMapSha256: entry.mapSha256, checked: { generatedSha256: entry.sha256, sources: files, direct, maps, bytes } });
      if (mapped.status !== 'resolved') cache.set(key, result(mapped.status, mapped.reason));
      else {
        const { source, line, column } = mapped.original;
        const owner = owningFunction(files.get(source), { line, column: column + 1 });
        const anchor = { buildId: pin.buildId, indexHash: index.indexHash, path: source, sha256: mapped.originalSha256,
          ...(owner ? { range: owner.span } : { position: { line, column } }) };
        const name = mapped.name;
        cache.set(key, { status: 'resolved', generated: { ...generated, sha256: entry.sha256 }, mapped: { path: source, line, column,
          ...(typeof name === 'string' && /^[A-Za-z_$][\w$]{0,47}$/.test(name) &&
            !/secret|token|password|credential|cookie|apikey|privatekey|[a-z0-9]{28}/i.test(name) && { symbol: name }) },
          method: mapped.method, mapSha256: mapped.mapSha256, anchor,
          ...(owner && { functionRef: 'function-' + semanticHash(anchor) }) });
      }
    }
    return cache.get(key);
  };
}

function addRow(rows, id, fields) {
  if (!rows.has(id)) rows.set(id, { id, ...fields, selfWeight: 0, inclusiveWeight: 0, selfSamples: 0, inclusiveSamples: 0 });
  return rows.get(id);
}

function addStack(rows, stack, weight, count) {
  const [leaf] = stack;
  leaf.selfWeight += weight;
  leaf.selfSamples += count;
  for (const row of new Set(stack)) {
    row.inclusiveWeight += weight;
    row.inclusiveSamples += count;
  }
}

// Work once per sampled leaf node, retaining stack multiplicity for recursion and
// for different generated frames that map into the same verified function.
async function aggregate(nodes, samples, identities, options) {
  const native = new Map();
  const byNode = new Map();
  for (const { id, callFrame } of nodes) {
    const { scriptId, url, functionName, lineNumber, columnNumber } = callFrame;
    const ref = 'frame-' + semanticHash([scriptId, url, functionName, lineNumber, columnNumber]);
    byNode.set(id, addRow(native, ref, { callFrame }));
  }
  const parents = new Map(nodes.flatMap(node => (node.children ?? []).map(child => [child, node.id])));
  const weights = new Map();
  let totalWeight = 0;
  let totalSamples = 0;
  for (const { nodeId, size } of samples) {
    const leaf = weights.get(nodeId) ?? { weight: 0, count: 0 };
    leaf.weight += size;
    leaf.count++;
    weights.set(nodeId, leaf);
    totalWeight += size;
    totalSamples++;
  }
  const stacks = [];
  for (const [nodeId, { weight, count }] of weights) {
    const frames = [];
    for (let id = nodeId; id !== undefined; id = parents.get(id)) {
      if (!byNode.has(id) || frames.length >= 128) throw evidenceError('UNSAFE_ARTIFACT', 'Invalid private profile stack');
      frames.push(byNode.get(id));
    }
    addStack(native, frames, weight, count);
    stacks.push({ nodeId, frames, weight, count });
  }

  const resolve = createProfileSymbolResolver(options);
  const groups = new Map();
  const frameCoverage = {};
  const reached = [...native.values()].filter(row => row.inclusiveSamples).sort(rank);
  for (const frame of reached) {
    const { callFrame, ...metrics } = frame;
    const symbol = await resolve(callFrame, identities.get(callFrame.scriptId));
    frame.public = { ...metrics, symbol };
    const status = frameCoverage[symbol.status] ??= { frames: 0, selfWeight: 0, selfSamples: 0 };
    status.frames++;
    status.selfWeight += frame.selfWeight;
    status.selfSamples += frame.selfSamples;
    const group = addRow(groups, symbol.functionRef ?? frame.id, { anchor: symbol.anchor, frames: [], frameCount: 0 });
    if (group.frames.length < 2) group.frames.push(frame.public);
    group.frameCount++;
    frame.group = group;
  }

  const stackRows = [];
  for (const { nodeId, frames, weight, count } of stacks) {
    const path = frames.map(frame => frame.group);
    addStack(groups, path, weight, count);
    const id = 'stack-' + semanticHash([options.artifactId, nodeId]);
    for (const group of new Set(path)) {
      group.stackRefs ??= [];
      group.stackRefs.push(id);
      group.stackRefs.sort(codepointCompare);
      if (group.stackRefs.length > maxRefs) group.stackRefs.pop();
    }
    stackRows.push({ id, selfWeight: weight, inclusiveWeight: weight, selfSamples: count, inclusiveSamples: count,
      depth: frames.length, path: frames.slice(0, maxRefs).map(frame => ({ frameRef: frame.id, groupRef: frame.group.id, symbol: frame.public.symbol })) });
  }
  return { groups: [...groups.values()].sort(rank), stacks: stackRows.sort(rank),
    frames: reached.map(frame => frame.public),
    summary: { totalWeight, totalSamples, frameCoverage, frameCount: reached.length, groupCount: groups.size, stackCount: stacks.length } };
}

async function pageProfile({ queryId, nodes, samples, identities, unit, coverage = [], parameters, page, options, header = {} }) {
  const profile = await aggregate(nodes, samples, identities, options);
  const view = parameters.symbolView ?? (queryId === 'cpu.callStacks' ? 'stacks' : 'groups');
  const source = profile[view];
  const rows = source.slice(0, parameters.topK ?? 100);
  const symbolSummary = { method: symbolVersion, unit, view, artifactId: options.artifactId, ...profile.summary,
    selection: { total: source.length, selected: rows.length, omitted: source.length - rows.length },
    coordinates: { lineBase: 1, columnBase: 0, rangeColumnBase: 1 },
    inclusive: 'once-per-sampled-stack-per-group' };
  const coverageStatus = !profile.summary.frameCount ? 'unavailable' :
    profile.summary.frameCoverage.resolved?.frames === profile.summary.frameCount ? 'complete' : 'partial';
  return pageEvidenceRows({ queryId, sourceVersion: symbolVersion, coverage, coverageStatus,
    header: { ...header, symbolSummary, totalKnown: rows.length === source.length }, rows,
    scope: semanticHash([queryId, parameters, symbolSummary, rows]), cursor: page.cursor, limit: page.limit ?? 50 });
}

export async function queryCpuSymbols({ manifest, evidence, queryId, parameters, page, load, options }) {
  if (Object.keys(parameters).some(key => !['threadId', 'topK', 'symbolize', 'symbolView'].includes(key))) {
    throw evidenceError('INVALID_ARGUMENT', 'Checked CPU symbols cover the full native profile window');
  }
  const coverage = evidence.coverage.filter(entry => entry.sourceId === cpuSource)
    .map(({ sourceId, adapterVersion, scope, status, interval, observedCount, droppedCount }) =>
      ({ sourceId, adapterVersion, scope, status, interval, observedCount, droppedCount }));
  const available = manifest.captureMode === 'cpu' && coverage.some(entry => ['complete', 'partial'].includes(entry.status) &&
    (!parameters.threadId || parameters.threadId === entry.scope.threadId));
  const result = available ? await load().catch(error => {
    if (error.code !== 'ARTIFACT_NOT_FOUND') throw error;
  }) : undefined;
  const identities = new Map();
  for (const { sourceId, data } of evidence.observations) {
    if (sourceId === cpuSource && data?.profileRole === 'function' && data.scriptSha256) {
      identities.set(String(data.scriptId), { ...data, path: data.generatedPath });
    }
  }
  const profile = result?.profile;
  return pageProfile({ queryId, parameters, page, coverage, unit: 'us',
    nodes: profile?.nodes ?? [], samples: profile?.samples.map((nodeId, i) => ({ nodeId, size: profile.timeDeltas[i] })) ?? [],
    identities, options: { ...options, artifactId: result?.artifactId, binding: manifest.buildBinding },
  });
}

export function queryAllocationSymbols(validated, symbolEvidence, sampling, args, options) {
  const nodes = [];
  const pending = [validated.profile.head];
  while (pending.length) {
    const { id, callFrame, children } = pending.pop();
    nodes.push({ id, callFrame, children: children.map(child => child.id) });
    for (const child of children) pending.push(child);
  }
  return pageProfile({ queryId: 'allocation.callsites', parameters: { topK: args.topK, symbolView: args.symbolView },
    page: { limit: args.limit, cursor: args.cursor }, unit: 'bytes', nodes, samples: validated.profile.samples,
    header: { sampling, estimator: 'sum-of-cdp-reported-per-sample-sizes' },
    identities: new Map(Array.isArray(symbolEvidence?.scripts)
      ? symbolEvidence.scripts.filter(entry => Array.isArray(entry) && /^\d{1,15}$/.test(entry[0]) &&
        typeof entry[1]?.path === 'string' && /^[a-f0-9]{64}$/.test(entry[1]?.scriptSha256) &&
        typeof entry[1]?.expectsSourceMap === 'boolean' && typeof entry[1]?.localSourceMap === 'boolean')
      : []),
    options: { ...options, binding: symbolEvidence?.buildBinding },
  });
}
