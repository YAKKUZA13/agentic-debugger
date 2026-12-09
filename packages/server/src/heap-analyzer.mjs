import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { createHash } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { Client, SdkErrorCode } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { findDevTools, ownedEnvironment } from './browser.mjs';
import { DebuggerError, errorEnvelope } from './errors.mjs';
import { heapBinding, namedClassRef, scopedNodeRef } from './heap-references.mjs';
import { allocationFailureSchema, heapCategories, heapOwnerApproval, snapshotLifecycleSummary, heapAggregateLimits, heapAggregateMethod, memoryAnalysisByteLimit, memoryAnalyzerVersion, memorySnapshotLimit, memoryVersion } from './memory-contract.mjs';

const nodeTypes = new Set(['hidden', 'array', 'string', 'object', 'code', 'closure', 'regexp', 'number', 'native',
  'synthetic', 'concatenated string', 'sliced string', 'symbol', 'bigint', 'object shape']);
const edgeTypes = new Set(['context', 'element', 'property', 'internal', 'hidden', 'shortcut', 'weak', 'invisible']);
const methods = ['get_heapsnapshot_details', 'get_heapsnapshot_class_nodes', 'compare_heapsnapshots',
  'get_heapsnapshot_retaining_paths', 'get_heapsnapshot_retainers', 'get_heapsnapshot_dominators',
  'get_heapsnapshot_object_details', 'close_heapsnapshot'];
const hash = text => createHash('sha256').update(text).digest('hex').slice(0, 32);
const unavailable = () => new DebuggerError('INCOMPATIBLE_BACKEND');

function finiteFields(data, names, signed = false) {
  if (!data || !names.every(name => Number.isSafeInteger(data[name]) && (signed || data[name] >= 0))) throw unavailable();
  return Object.fromEntries(names.map(name => [name, data[name]]));
}

function positiveFields(data, names) {
  return Object.fromEntries(names.filter(name => Number.isSafeInteger(data?.[name]) && data[name] >= 0).map(name => [name, data[name]]));
}

function classRef(name) {
  if (typeof name !== 'string' || name.length > 65536) throw unavailable();
  return `class-${hash(name)}`;
}

function snapshotTotals(data) {
  return finiteFields(data?.heapSnapshot?.aggregateStats, ['objectCount', 'totalSelfSize']);
}

function rows(source, max, mapper) {
  if (!Array.isArray(source) || source.length > max) throw unavailable();
  return source.map(mapper);
}

function classRows(data, args, binding) {
  return rows(data.heapSnapshotAggregates, args.limit, row => ({
    ...finiteFields(row, ['id', 'count', 'selfSize', 'retainedSize']), classRef: classRef(row.className),
    scopedClassRef: namedClassRef(binding, row.className),
    ...(args.matchClass !== undefined && { matched: args.matchClass === row.className }),
  }));
}

function pageData(args, projected, data) {
  // The upstream pagination field has previously used totalPages. If unavailable, a full page is only a continuation hint.
  const totalPages = data.pagination?.totalPages;
  const more = Number.isSafeInteger(totalPages) ? args.page + 1 < totalPages : projected.length === args.limit;
  return { page: args.page, limit: args.limit, more, totalKnown: false, ...(more && { nextPage: args.page + 1 }) };
}

function pathRows(data, args) {
  const roots = data?.heapSnapshotRetainingPaths?.paths;
  const limits = data?.heapSnapshotRetainingPaths?.limitsReached;
  if (!Array.isArray(roots) || roots.length > args.maxNodes || !limits || typeof limits !== 'object') throw unavailable();
  const output = [];
  const pending = roots.map(value => ({ value, from: args.nodeId, depth: 1 })).reverse();
  while (pending.length && output.length < args.maxNodes) {
    const { value, from, depth } = pending.pop();
    if (!Array.isArray(value.children) || value.children.length > args.maxNodes || depth > args.maxDepth + 1) throw unavailable();
    output.push({ ...finiteFields(value, ['nodeId']), from, depth,
      ...(Number.isSafeInteger(value.distance) && { distance: value.distance }),
      edgeType: edgeTypes.has(value.edgeType) ? value.edgeType : 'other',
      ...(args.matchEdge !== undefined && { matched: args.matchEdge === value.edgeName }),
    });
    for (const child of [...value.children].reverse()) pending.push({ value: child, from: value.nodeId, depth: depth + 1 });
  }
  return { items: output, bounded: pending.length > 0 || Object.values(limits).some(hit => hit === true) };
}

function matchesNamespace(left, right) {
  return /^[a-f0-9-]{36}$/.test(left.namespace) && left.namespace === right.namespace && left.scope?.documentId === right.scope?.documentId &&
    left.scope?.isolateId === right.scope?.isolateId && left.scope?.targetId === right.scope?.targetId &&
    ['snapshot-collection', 'explicit-plus-snapshot-collection'].includes(left.gcPolicy) && left.gcPolicy === right.gcPolicy;
}

async function findNamedPage(invoke, method, parameters, field, args) {
  if (args.matchClass === undefined) {
    const data = await invoke(method, { ...parameters, pageIdx: args.page, pageSize: args.limit });
    return { data, projectedArgs: args };
  }
  const pageSize = 48;
  const maxPages = 24;
  let data;
  for (let pageIdx = 0; pageIdx < maxPages; pageIdx++) {
    data = await invoke(method, { ...parameters, pageIdx, pageSize });
    const values = data[field];
    if (!Array.isArray(values) || values.length > pageSize) throw unavailable();
    const matches = values.filter(item => item.className === args.matchClass);
    if (matches.length || values.length < pageSize || data.pagination?.totalPages <= pageIdx + 1) {
      return { data: { ...data, [field]: matches.slice(0, args.limit), pagination: { totalPages: 1 } },
        projectedArgs: { ...args, page: 0 }, namedSearch: { pages: pageIdx + 1, matched: matches.length > 0, bounded: false } };
    }
  }
  return { data: { ...data, [field]: [], pagination: { totalPages: 1 } }, projectedArgs: { ...args, page: 0 },
    namedSearch: { pages: maxPages, matched: false, bounded: true } };
}

async function findSurvivors(invoke, left, right, args, analyzer) {
  const body = { type: 'survivors', analyzer, baseline: args.baseline, current: args.current };
  if (!matchesNamespace(left.stage, right.stage)) return { ...body, status: 'unavailable', reason: 'heap-namespace-mismatch', items: [] };
  const samples = [];
  for (const file of [left, right]) {
    const { data, namedSearch } = await findNamedPage(invoke, 'get_heapsnapshot_details', { filePath: file.path, maxNameLength: 32 },
      'heapSnapshotAggregates', { ...args, page: 0 });
    const row = data.heapSnapshotAggregates[0];
    if (!row) {
      samples.push({ ids: [], bounded: namedSearch.bounded });
      continue;
    }
    const size = 48;
    const matching = await invoke('get_heapsnapshot_class_nodes', { filePath: file.path, id: finiteFields(row, ['id']).id,
      pageIdx: 0, pageSize: size, maxNameLength: 32 });
    samples.push({ ids: rows(matching.heapSnapshotNodes, size, node => finiteFields(node, ['id']).id),
      bounded: (matching.pagination?.totalPages ?? (matching.heapSnapshotNodes.length === size ? 2 : 1)) > 1 });
  }
  const [before, after] = samples;
  const ids = new Set(before.ids);
  const survivors = after.ids.filter(id => ids.has(id)).sort((a, b) => a - b);
  return { ...body, status: before.bounded || after.bounded ? 'partial' : 'complete',
    classRef: classRef(args.matchClass), observedCount: survivors.length, items: survivors.slice(0, args.limit),
    bounded: before.bounded || after.bounded || survivors.length > args.limit };
}

const legacyOperations = ['compare', 'classes', 'instances', 'survivors'];
const aggregateOperations = [...legacyOperations, 'node', 'resolve', 'search'];
const isReferenceQuery = args => args.mode === 'resolve' || args.mode === 'search';
const referenceIdentity = args => ({ type: args.mode, analyzer: heapAggregateMethod, snapshot: args.snapshot,
  ...(args.referenceKind && { referenceKind: args.referenceKind }) });
const unenriched = (args, reason) => ({ ...referenceIdentity(args), status: 'unenriched', reason, items: [] });
const graphOperations = ['retainers', 'dominators'];

export function heapCapabilities({ large = false, capture = true, ownerNames = false } = {}) {
  return {
    scope: 'main-renderer-isolate', captureRawLimit: capture ? memorySnapshotLimit : 0,
    analysisSupportedRawLimit: large ? memorySnapshotLimit : memoryAnalysisByteLimit,
    captureLimitPolicy: 'Per-stage ceiling. Available store quota and free disk can reduce it. Chrome internal snapshot buffers are outside this bound.',
    preflightEligibility: 'Snapshot size and shape are unknown before capture.',
    diskCacheQuotaBytes: 0,
    references: { categories: heapCategories, details: ownerNames ? ['sanitized', 'owner'] : ['sanitized'],
      maxEnvelopeBytes: 32 * 1024 },
    methods: {
      [heapAggregateMethod]: { operations: aggregateOperations, rawLimit: large ? memorySnapshotLimit : memoryAnalysisByteLimit,
        ...heapAggregateLimits, memoryBudgetKind: 'V8 old space, not process RSS', compatibility: 'V8 flat snapshot tables' },
      devtools: { operations: [...legacyOperations, ...graphOperations], rawLimit: memoryAnalysisByteLimit,
        version: memoryAnalyzerVersion, oldSpaceMiB: 512, dependencyStatus: findDevTools()?.version === memoryAnalyzerVersion ? 'present' : 'missing' },
    },
  };
}

export function analysisEligibility(stage, capabilities) {
  return Object.fromEntries(Object.entries(capabilities.methods).map(([method, details]) => {
    const reason = stage.bytes > details.rawLimit ? 'analysis-raw-bytes'
      : details.dependencyStatus === 'missing' ? 'dependency-missing' : undefined;
    return [method, { status: reason ? 'analysis-unavailable' : 'candidate', operations: details.operations,
      ...(reason && { reason }), rawLimit: details.rawLimit }];
  }));
}

function analysisUnavailable(args, analyzer, reason, rawLimit, code = 'LIMIT_EXCEEDED') {
  return { type: args.mode, analyzer, status: 'unavailable', code, reason, rawLimit, totalKnown: false, items: [],
    ...(args.snapshot ? { snapshot: args.snapshot } : { baseline: args.baseline, current: args.current }),
    nextStep: reason === 'analysis-raw-bytes'
      ? 'Read the capture checkpoint. For aggregate queries use v8-self-size-v1 within the configured budget, or capture a smaller workload.'
      : 'Read the capture checkpoint and use a smaller snapshot. Graph queries require the pinned DevTools analyzer.' };
}

async function usingAggregate(files, args, rawLimit, signal, ownerNames) {
  const { cursor, page = 0, ...query } = args;
  const inputs = files.map(({ path, stage }) => ({ path, bytes: stage.bytes, sha256: stage.sha256,
    binding: heapBinding(stage) }));
  const binding = inputs.map(file => file.binding);
  const cursorFor = index => `${index}.${hash(JSON.stringify(isReferenceQuery(args)
    ? [binding, files[0].stage.scope, query, ownerNames, index] : [binding, query, index]))}`;
  const index = cursor ? Number(cursor.split('.')[0]) : page;
  if (cursor && cursor !== cursorFor(index)) throw new DebuggerError('INVALID_ARGUMENT');
  const nodeRef = (fileIndex, id) => scopedNodeRef(binding[fileIndex], id);
  if (args.mode === 'node' && args.nodeRef !== nodeRef(0, args.nodeId)) throw new DebuggerError('ARTIFACT_NOT_FOUND');
  const sameNamespace = files.length === 2 && matchesNamespace(files[0].stage, files[1].stage);
  const identity = args.snapshot ? { snapshot: args.snapshot } : { baseline: args.baseline, current: args.current };
  if (args.mode === 'survivors' && !sameNamespace) {
    return { type: args.mode, analyzer: heapAggregateMethod, ...identity, items: [],
      status: 'unavailable', reason: 'heap-namespace-mismatch', totalKnown: false };
  }
  signal?.throwIfAborted();
  const deadline = AbortSignal.timeout(heapAggregateLimits.deadlineMs);
  const stop = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const result = await new Promise((resolve, reject) => {
    let closed = false;
    let complete;
    const child = execFile(process.execPath, [`--max-old-space-size=${heapAggregateLimits.oldSpaceMiB}`,
      fileURLToPath(new URL('./heap-aggregate-worker.mjs', import.meta.url))], {
      env: ownedEnvironment(), killSignal: 'SIGKILL', maxBuffer: heapAggregateLimits.maxOutputBytes,
    }, (error, stdout) => {
      complete = () => {
        if (stop.aborted && stop.reason === deadline.reason) resolve({ code: 'TIMEOUT', reason: 'analysis-deadline' });
        else if (stop.aborted) reject(new DebuggerError('CANCELLED'));
        else if (error?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') resolve({ code: 'LIMIT_EXCEEDED', reason: 'analysis-output-bytes' });
        else if (error) resolve({ code: 'CAPTURE_FAILED', reason: 'analysis-process' });
        else {
          try { resolve(JSON.parse(stdout)); }
          catch { resolve({ code: 'CAPTURE_FAILED', reason: 'analysis-process-output' }); }
        }
      };
      if (closed) complete();
    });
    const terminate = () => child.kill('SIGKILL');
    stop.addEventListener('abort', terminate, { once: true });
    if (stop.aborted) terminate();
    child.once('close', () => {
      stop.removeEventListener('abort', terminate);
      closed = true;
      complete?.();
    });
    child.stdin.on('error', () => {}); // The child may exit before reading the bounded request.
    child.stdin.end(JSON.stringify({ files: inputs, args: { ...query, page: index }, rawLimit, sameNamespace, ownerNames }));
  });
  if (result.reason && isReferenceQuery(args)) return unenriched(args, result.reason);
  if (result.reason) return analysisUnavailable(args, heapAggregateMethod, result.reason, rawLimit, result.code);
  if (result.code) throw new DebuggerError(result.code);
  const value = result.value;
  if (isReferenceQuery(args)) {
    const subject = value.class ?? value.node;
    const ownerEnriched = subject?.name || value.items?.some(row => row.name) ||
      value.retainingPath?.edges.some(row => row.name);
    return { ...referenceIdentity(args), namespace: files[0].stage.namespace, ...value,
      detail: args.detail, coverage: { target: 'main', size: 'self-size', retainedSize: 'unavailable' },
      ...(value.status === 'resolved' && args.detail === 'owner' && {
        enrichment: ownerEnriched ? { status: 'resolved' } : { status: 'unenriched', reason: 'name-not-approved' },
      }),
      ...(value.more && { nextCursor: cursorFor(index + 1) }) };
  }
  if (args.mode === 'instances' || args.mode === 'survivors') {
    const current = args.mode === 'survivors' ? 1 : 0;
    value.items = value.items.map(item => ({ ...item, nodeRef: nodeRef(current, item.id),
      ...(current === 1 && { baselineNodeRef: nodeRef(0, item.id) }) }));
  }
  return { type: args.mode, analyzer: heapAggregateMethod, ...identity, ...value,
    coverage: { target: 'main', size: 'self-size', retainedSize: 'unavailable',
      ...(args.mode === 'survivors' && { identity: 'same-namespace-v8-object-id', nodeType: 'object' }) },
    ...(result.value.more && { nextCursor: cursorFor(index + 1) }) };
}

export function publicMemory(record, capabilities = heapCapabilities()) {
  const stages = record.stages.map(stage => ({
    stage: stage.stage, artifactId: stage.artifactId, kind: stage.kind,
    ...positiveFields(stage, ['bytes', 'chunks']),
    ...(Number.isFinite(stage.milliseconds) && { milliseconds: stage.milliseconds }),
    ...(stage.gcPolicy && { gcPolicy: stage.gcPolicy }),
    ...(record.plan && /^[a-f0-9]{64}$/.test(stage.sha256) && { sha256: stage.sha256 }),
    ...(record.plan && /^[a-f0-9-]{36}$/.test(stage.namespace) && { namespace: stage.namespace }),
    ...(record.plan && z.iso.datetime().safeParse(stage.startedAt).success && { startedAt: stage.startedAt }),
    ...(record.plan && z.iso.datetime().safeParse(stage.finishedAt).success && { finishedAt: stage.finishedAt }),
    ...(stage.kind === 'heap-snapshot' && { analysisEligibility: analysisEligibility(stage, capabilities) }),
    scope: { target: 'main', documentRef: `document-${hash(String(stage.scope?.documentId))}` },
    counters: { jsHeap: positiveFields(stage.counters?.jsHeap, ['usedSize', 'totalSize']),
      dom: positiveFields(stage.counters?.dom, ['documents', 'nodes', 'jsEventListeners']) },
    ...(stage.summary && { sampling: {
      ...positiveFields(stage.summary, ['samplingInterval', 'samples', 'sampledBytes', 'siteCount']), inclusion: stage.summary.inclusion,
      ...(typeof stage.summary.methodFingerprint === 'string' && /^allocation-[a-f0-9]{64}$/.test(stage.summary.methodFingerprint) &&
        { methodFingerprint: stage.summary.methodFingerprint }),
      samplingMs: stage.summary.samplingMs, estimator: 'sum-of-cdp-reported-per-sample-sizes',
      sites: (stage.summary.sites ?? []).slice(0, 20).map(site => ({
        ...(typeof site.siteRef === 'string' && /^site-[a-f0-9]{32}$/.test(site.siteRef) && { siteRef: site.siteRef }),
        ...positiveFields(site, ['samples', 'sampledBytes']),
      })),
    } }),
  }));
  const failure = allocationFailureSchema.safeParse(record.allocationFailure);
  const lifecycle = snapshotLifecycleSummary.safeParse({
    phase: record.lifecycle?.phase, elapsedMs: record.lifecycle?.elapsedMs,
    completedLoads: record.lifecycle?.completedLoads, readinessVerified: record.lifecycle?.readinessVerified,
    postCleanupVerified: record.lifecycle?.postCleanupVerified, gc: record.plan?.gc, repeats: record.plan?.repeats,
    planHash: record.scenarioHash,
  });
  return { type: 'memory-artifact', version: memoryVersion, artifactId: record.id, kind: record.mode,
    status: record.status, errorCode: record.errorCode, stages,
    ...(failure.success && { allocationFailure: failure.data }),
    ...(record.plan && lifecycle.success && { lifecycle: lifecycle.data }),
    ...(record.mode === 'three-snapshots' && { interpretation: 'retention-candidate-only' }),
    coverage: { target: 'main', snapshots: record.mode === 'sampling' ? 'not-applicable' : stages.length ? 'available' : 'unavailable',
      allocation: record.mode === 'sampling' ? stages.length ? 'available' : 'unavailable' : 'not-applicable',
      gcAttribution: 'unavailable', native: 'unavailable', wasm: 'unavailable', gpu: 'unavailable' } };
}

async function usingAnalyzer(root, paths, audit, signal, run) {
  const devtools = findDevTools();
  if (!devtools || devtools.version !== memoryAnalyzerVersion) throw new DebuggerError('DEPENDENCY_MISSING');
  const client = new Client({ name: 'agentic-debugger-heap-analysis', version: memoryVersion });
  const transport = new StdioClientTransport({ command: process.execPath, cwd: dirname(devtools.bin), stderr: 'ignore',
    maxBufferSize: 512 * 1024, args: [devtools.bin, '--memoryDebugging', '--experimentalStructuredContent',
      `--filesystemRoot=${resolve(root)}`, '--no-usageStatistics', '--no-performanceCrux', '--no-javascriptEvaluation', '--no-fileNavigations'],
    env: ownedEnvironment({ CHROME_DEVTOOLS_MCP_NO_USAGE_STATISTICS: '1', CHROME_DEVTOOLS_MCP_NO_UPDATE_CHECKS: '1',
      NODE_OPTIONS: '--max-old-space-size=512' }),
  });
  const timer = AbortSignal.timeout(38000);
  const deadline = signal ? AbortSignal.any([timer, signal]) : timer;
  async function invoke(name, args, closing = false) {
    if (!methods.includes(name)) throw new DebuggerError('INVALID_ARGUMENT');
    const request = async () => {
      const result = await client.callTool({ name, arguments: args }, { timeout: closing ? 1500 : 12000,
        signal: closing ? AbortSignal.timeout(1500) : deadline });
      if (result.isError) throw new DebuggerError('CAPTURE_FAILED');
      if (!closing && (!result.structuredContent || typeof result.structuredContent !== 'object')) throw unavailable();
      return result.structuredContent;
    };
    try { return await (audit ? audit.measureUpstream('devtools-mcp', name, undefined, request) : request()); }
    catch (error) {
      if (deadline.aborted) throw new DebuggerError(timer.aborted ? 'TIMEOUT' : 'CANCELLED');
      const code = error?.code === SdkErrorCode.RequestTimeout ? 'TIMEOUT' : errorEnvelope(error).code;
      throw new DebuggerError(code === 'INTERNAL' ? 'CAPTURE_FAILED' : code);
    }
  }
  try {
    await client.connect(transport, { timeout: 5000, signal: deadline });
    if (client.getServerVersion()?.version !== memoryAnalyzerVersion) throw unavailable();
    const { tools } = await client.listTools(undefined, { timeout: 5000, signal: deadline });
    if (!methods.every(name => tools.some(tool => tool.name === name))) throw unavailable();
    return await run(invoke);
  } finally {
    try { await Promise.allSettled([...new Set(paths)].map(filePath => invoke('close_heapsnapshot', { filePath }, true))); }
    finally { await client.close(); }
  }
}

export async function inspectHeap(root, store, args, audit, { large = false, signal, ownerNames = [] } = {}) {
  signal?.throwIfAborted();
  const referenceQuery = isReferenceQuery(args);
  const scopePrefix = referenceQuery && `${args.snapshot.artifactId}:${args.snapshot.stage}:`;
  const approved = args.detail === 'owner' && scopePrefix
    ? [...new Set(ownerNames.filter(entry => heapOwnerApproval.test(entry) && entry.startsWith(scopePrefix)).map(entry => entry.slice(scopePrefix.length)))].sort()
    : [];
  if (args.detail === 'owner' && !approved.length) return unenriched(args, 'owner-detail-denied');
  const pair = args.mode === 'compare' || args.mode === 'survivors';
  const readSnapshot = reference => store.getMemorySnapshot(reference);
  const files = await Promise.all((pair ? [args.baseline, args.current] : [args.snapshot]).map(readSnapshot))
    .catch(error => {
      if (referenceQuery && errorEnvelope(error).code === 'ARTIFACT_NOT_FOUND') return undefined;
      throw error;
    });
  if (!files) return unenriched(args, 'snapshot-unavailable');
  signal?.throwIfAborted();
  const aggregate = args.method === heapAggregateMethod;
  const rawLimit = aggregate && large ? memorySnapshotLimit : memoryAnalysisByteLimit;
  const analyzer = aggregate ? heapAggregateMethod : `chrome-devtools-mcp-${memoryAnalyzerVersion}`;
  if (files.some(file => file.stage.bytes > rawLimit)) {
    return referenceQuery ? unenriched(args, 'analysis-raw-bytes')
      : analysisUnavailable(args, analyzer, 'analysis-raw-bytes', rawLimit);
  }
  const result = aggregate ? await usingAggregate(files, args, rawLimit, signal, approved)
    : await usingAnalyzer(root, files.map(file => file.path), audit, signal, async invoke => {
    const [left, right] = files;
    const binding = heapBinding(left.stage);
    const nodeRef = id => scopedNodeRef(binding, id);
    if (args.mode === 'survivors') return findSurvivors(invoke, left, right, args, analyzer);
    if (args.mode === 'dominators') {
      const chain = await invoke('get_heapsnapshot_dominators', { filePath: left.path, nodeId: args.nodeId, maxNameLength: 32 });
      const items = chain.heapSnapshotDominators;
      if (!Array.isArray(items)) throw unavailable();
      const start = args.page * args.limit;
      const more = start + args.limit < items.length;
      return { type: 'dominators', analyzer, snapshot: args.snapshot, nodeId: args.nodeId,
        page: args.page, limit: args.limit, totalKnown: true, total: items.length, more, ...(more && { nextPage: args.page + 1 }),
        items: rows(items.slice(start, start + args.limit), args.limit, row => finiteFields(row, ['nodeId', 'selfSize', 'retainedSize'])) };
    }
    if (args.mode === 'retainers') {
      const result = await invoke('get_heapsnapshot_retaining_paths', { filePath: left.path, nodeId: args.nodeId,
        maxDepth: args.maxDepth, maxNodes: args.maxNodes, maxSiblings: 4, maxNameLength: 32 });
      const chain = await invoke('get_heapsnapshot_dominators', { filePath: left.path, nodeId: args.nodeId, maxNameLength: 32 });
      const dominators = chain.heapSnapshotDominators;
      if (!Array.isArray(dominators)) throw unavailable();
      const details = await invoke('get_heapsnapshot_object_details', { filePath: left.path, nodeId: args.nodeId, maxNameLength: 32 });
      const adjacent = await invoke('get_heapsnapshot_retainers', { filePath: left.path, nodeId: args.nodeId, pageIdx: 0,
        pageSize: Math.min(args.maxNodes, 16), maxNameLength: 32 });
      const node = details.heapSnapshotObjectDetails;
      const projected = pathRows(result, args);
      return { type: 'retainers', analyzer, snapshot: args.snapshot, nodeId: args.nodeId, nodeRef: nodeRef(args.nodeId), items: projected.items.map(row => ({ ...row,
          nodeRef: nodeRef(row.nodeId), fromRef: nodeRef(row.from) })),
        bounded: projected.bounded || dominators.length > 32,
        immediate: rows(adjacent.heapSnapshotNodes, 16, row => ({ ...finiteFields(row.node, ['id', 'selfSize', 'retainedSize']),
          nodeRef: nodeRef(row.node.id), edgeType: edgeTypes.has(row.type) ? row.type : 'other',
          ...(args.matchEdge !== undefined && { matched: args.matchEdge === row.name }) })),
        dominators: rows(dominators.slice(0, 32), 32, row => ({
          ...finiteFields(row, ['nodeId', 'selfSize', 'retainedSize']), nodeRef: nodeRef(row.nodeId) })),
        ...(node && { node: { ...positiveFields(node, ['id', 'selfSize', 'retainedSize', 'detachedness', 'retainerCount']),
          nodeRef: nodeRef(node.id), type: nodeTypes.has(node.type) ? node.type : 'other' } }) };
    }
    const page = { pageIdx: args.page, pageSize: args.limit, maxNameLength: 32 };
    if (args.mode === 'classes') {
      const { data, projectedArgs, namedSearch } = await findNamedPage(invoke, 'get_heapsnapshot_details',
        { filePath: left.path, maxNameLength: 32 }, 'heapSnapshotAggregates', args);
      const items = classRows(data, projectedArgs, binding);
      return { type: 'classes', analyzer, snapshot: args.snapshot, totals: snapshotTotals(data), items,
        ...pageData(projectedArgs, items, data), ...(namedSearch && { namedSearch }) };
    }
    if (args.mode === 'instances') {
      const data = await invoke('get_heapsnapshot_class_nodes', { filePath: left.path, id: args.classId, ...page });
      const items = rows(data.heapSnapshotNodes, args.limit, row => ({ ...finiteFields(row, ['id', 'selfSize', 'retainedSize']),
        nodeRef: nodeRef(row.id), type: nodeTypes.has(row.type) ? row.type : 'other' }));
      return { type: 'instances', analyzer, snapshot: args.snapshot, classId: args.classId, items, ...pageData(args, items, data) };
    }
    if (!matchesNamespace(left.stage, right.stage)) {
      const totals = await Promise.all([left, right].map(async file => snapshotTotals(await invoke('get_heapsnapshot_details', {
        filePath: file.path, pageIdx: 0, pageSize: 1, maxNameLength: 32 }))));
      return { type: 'compare', analyzer, baseline: args.baseline, current: args.current, comparison: 'aggregate-only',
        baselineTotals: totals[0], currentTotals: totals[1], items: [] };
    }
    const { data, projectedArgs, namedSearch } = await findNamedPage(invoke, 'compare_heapsnapshots',
      { baseFilePath: left.path, currentFilePath: right.path, maxNameLength: 32 }, 'heapSnapshotClassDiffs', args);
    const keys = ['addedCount', 'removedCount', 'countDelta', 'addedSize', 'removedSize', 'sizeDelta'];
    const items = rows(data.heapSnapshotClassDiffs, projectedArgs.limit, row => ({ ...finiteFields(row, ['index']),
      ...finiteFields(row, keys, true), classRef: classRef(row.className),
      baselineClassRef: namedClassRef(binding, row.className),
      currentClassRef: namedClassRef(heapBinding(right.stage), row.className),
      ...(args.matchClass !== undefined && { matched: args.matchClass === row.className }) }));
    return { type: 'compare', analyzer, baseline: args.baseline, current: args.current, comparison: 'same-namespace',
      totals: finiteFields(data.heapSnapshot?.classDiffStats, keys, true), items, ...pageData(projectedArgs, items, data),
      ...(namedSearch && { namedSearch }) };
  });
  // Reject results if either immutable upstream input changed between the validated read and analysis.
  const verified = await Promise.all((pair ? [args.baseline, args.current] : [args.snapshot])
    .map(reference => store.getMemorySnapshot(reference)));
  if (verified.some((file, i) => file.stage.sha256 !== files[i].stage.sha256 ||
    file.stage.artifactId !== files[i].stage.artifactId || file.stage.namespace !== files[i].stage.namespace ||
    file.stage.gcPolicy !== files[i].stage.gcPolicy ||
    !['documentId', 'isolateId', 'targetId'].every(key => file.stage.scope[key] === files[i].stage.scope[key]))) {
    throw new DebuggerError('UNSAFE_ARTIFACT');
  }
  signal?.throwIfAborted();
  return result;
}
