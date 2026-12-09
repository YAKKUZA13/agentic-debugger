import { DebuggerError, errorEnvelope } from './errors.mjs';
import { codepointCompare, measured, observationId, semanticHash } from './evidence/index.mjs';

export const cpuCaptureProfile = 'cpu';
export const cpuVersion = 'cdp-profiler-timed-samples-v1';
export const cpuSampleIntervalUs = 1000;
export const cpuMaxDurationMs = 20_000;
export const cpuProfileFile = 'cpu-profile.json';
export const cpuProfileByteLimit = 12 * 1024 * 1024;
export const cpuSource = 'cdp-cpu';

const maxNodes = 8192;
const maxDepth = 128;
const maxSamples = 100_000;
const maxGroups = 2000;
const unavailableScope = { status: 'unavailable', observedCount: 0 };
const identifier = /^[a-zA-Z_$][a-zA-Z0-9_$.]{0,63}$/;
const sensitive = /secret|token|password|credential|(?:[A-Za-z0-9]{28})/i;
const v8Nodes = new Set(['(root)', '(anonymous)', '(program)', '(idle)', '(garbage collector)']);

export const cpuArtifactId = runId => 'artifact-' + semanticHash([runId, 'cpu-profile']);

function invalidProfile() {
  return new DebuggerError('CAPTURE_FAILED');
}

function bounded(operation, ms, parent) {
  const deadline = AbortSignal.timeout(ms);
  const signal = parent ? AbortSignal.any([parent, deadline]) : deadline;
  signal.throwIfAborted();
  const resolvers = Promise.withResolvers();
  const cancel = () => resolvers.reject(signal.reason);
  signal.addEventListener('abort', cancel, { once: true });
  return Promise.race([Promise.resolve().then(operation), resolvers.promise]).finally(() => signal.removeEventListener('abort', cancel));
}

export function startCpuCollector({ send, close, signal }) {
  let dispatched = false;
  let active = false;
  let enableDispatched = false;
  let isolateId;
  async function begin(workloadSignal = signal) {
    workloadSignal.throwIfAborted();
    try {
      ({ id: isolateId } = await bounded(() => send('Runtime.getIsolateId'), 1000, workloadSignal));
      if (typeof isolateId !== 'string' || !/^[a-zA-Z0-9._:-]{1,96}$/.test(isolateId)) throw new DebuggerError('UNSUPPORTED_CAPABILITY');
      enableDispatched = true;
      await bounded(() => send('Profiler.enable'), 1000, workloadSignal);
      await bounded(() => send('Profiler.setSamplingInterval', { interval: cpuSampleIntervalUs }), 1000, workloadSignal);
    } catch (error) {
      if (['TIMEOUT', 'CANCELLED', 'BROWSER_DISCONNECTED'].includes(errorEnvelope(error).code)) throw error;
      throw new DebuggerError('UNSUPPORTED_CAPABILITY');
    }
    workloadSignal.throwIfAborted();
    dispatched = true;
    await bounded(() => send('Profiler.start'), 2000, workloadSignal);
    active = true;
  }
  async function finish() {
    let code;
    let profile;
    let stable = false;
    try {
      if (dispatched) {
        ({ profile } = await bounded(() => send('Profiler.stop'), 4000));
        const endingIsolate = await bounded(() => send('Runtime.getIsolateId'), 1000);
        stable = active && endingIsolate.id === isolateId;
      }
    } catch (error) {
      code = errorEnvelope(error).code;
    } finally {
      try { if (enableDispatched) await bounded(() => send('Profiler.disable'), 1200); }
      catch { code ??= 'BROWSER_DISCONNECTED'; }
      if (code) await bounded(close, 3000).catch(() => {});
    }
    return { profile, isolateId, stable, code };
  }
  return { begin, finish };
}

export function framePath(frame, origin) {
  try {
    const url = new URL(frame.url);
    const path = url.pathname.slice(1);
    if (url.origin === origin && !url.search && !url.hash && !url.username && !url.password && !sensitive.test(path) &&
        path.length <= 255 && path.split('/').every(part => /^[\w.-]{1,60}$/.test(part) && !['.', '..'].includes(part))) {
      return path;
    }
  } catch { /* Native and anonymous locations do not have a resolvable local path. */ }
}

// Query script metadata after stopping the profiler so the diagnostic does not change the sampled workload.
export async function collectScriptIdentities({ frames, isolateId, origin, cdp, send, close, signal }) {
  if (!Array.isArray(frames) || frames.length > 40_000 || signal.aborted) return undefined;
  const wanted = new Map(frames.flatMap(frame => {
    const path = frame && framePath(frame, origin);
    return path && typeof frame.scriptId === 'string' && /^\d{1,15}$/.test(frame.scriptId) ? [[frame.scriptId, frame.url]] : [];
  }));
  const scripts = new Map();
  if (!wanted.size) return scripts;
  let enabled = false;
  const rejected = new Set();
  let frameId;
  let failedCleanup = false;
  function parsed(event) {
    const { scriptId, url, hash, startLine, startColumn, hasSourceURL, sourceMapURL, executionContextAuxData } = event;
    if (!wanted.has(scriptId) || rejected.has(scriptId)) return;
    if (wanted.get(scriptId) !== url || startLine !== 0 || startColumn !== 0 || hasSourceURL || event.isLiveEdit ||
        executionContextAuxData?.isDefault !== true || executionContextAuxData?.frameId !== frameId ||
        typeof hash !== 'string' || !/^[a-f0-9]{64}$/i.test(hash) || event.scriptLanguage === 'WebAssembly' || scripts.has(scriptId)) {
      scripts.delete(scriptId);
      rejected.add(scriptId);
      return;
    }
    const companion = url.slice(url.lastIndexOf('/') + 1) + '.map';
    const expectsSourceMap = typeof sourceMapURL === 'string' && sourceMapURL.length > 0;
    scripts.set(scriptId, { url, path: framePath({ url }, origin), scriptSha256: hash.toLowerCase(), expectsSourceMap,
      localSourceMap: [companion, './' + companion].includes(sourceMapURL) });
  }
  try {
    const { frameTree } = await bounded(() => send('Page.getFrameTree'), 1000, signal);
    frameId = frameTree.frame.id;
    if (new URL(frameTree.frame.url).origin !== origin) return undefined;
    cdp.on('Debugger.scriptParsed', parsed);
    enabled = true;
    await bounded(() => send('Debugger.enable', { maxScriptsCacheSize: 0 }), 1500, signal);
    const endingIsolate = await bounded(() => send('Runtime.getIsolateId'), 1000, signal);
    if (endingIsolate.id !== isolateId) return undefined;
  } catch { return undefined; }
  finally {
    cdp.off('Debugger.scriptParsed', parsed);
    if (enabled) {
      try { await bounded(() => send('Debugger.disable'), 1200); }
      catch { failedCleanup = true; await bounded(close, 3000).catch(() => {}); }
    }
  }
  return failedCleanup ? undefined : scripts;
}

function callFrame(frame, origin, scripts) {
  if (!frame || typeof frame.scriptId !== 'string' || frame.scriptId.length > 128 ||
      typeof frame.functionName !== 'string' || frame.functionName.length > 4096 ||
      typeof frame.url !== 'string' || frame.url.length > 8192 ||
      !Number.isSafeInteger(frame.lineNumber) || !Number.isSafeInteger(frame.columnNumber)) {
    throw invalidProfile();
  }
  const key = semanticHash([frame.scriptId, frame.url, frame.functionName, frame.lineNumber, frame.columnNumber]);
  const name = frame.functionName || '(anonymous)';
  const label = v8Nodes.has(name) || (identifier.test(name) && !sensitive.test(name)) ? name : undefined;
  const path = framePath(frame, origin);
  const { url, path: _path, ...identity } = scripts?.get(frame.scriptId) ?? {};
  return {
    key, label, ...(path && { generatedPath: path }), generatedLine: frame.lineNumber + 1,
    generatedColumn: frame.columnNumber, scriptId: /^\d{1,15}$/.test(frame.scriptId) ? Number(frame.scriptId) : undefined,
    special: v8Nodes.has(name) && name !== '(anonymous)', scriptIdentity: path && url === frame.url ? identity : undefined,
  };
}

function parentsFor(nodes, origin, scripts) {
  const byId = new Map();
  const parents = new Map();
  for (const node of nodes) {
    if (!node || !Number.isSafeInteger(node.id) || node.id < 1 || byId.has(node.id) ||
        (node.children !== undefined && (!Array.isArray(node.children) || node.children.length > maxNodes))) throw invalidProfile();
    byId.set(node.id, callFrame(node.callFrame, origin, scripts));
    for (const child of node.children ?? []) {
      if (!Number.isSafeInteger(child) || parents.has(child)) throw invalidProfile();
      parents.set(child, node.id);
    }
  }
  if (parents.has(nodes[0].id) || parents.size !== nodes.length - 1 ||
      [...parents.keys()].some(id => !byId.has(id))) throw invalidProfile();
  return { byId, parents };
}

function addMetricRow(groups, identity, frame) {
  let row = groups.get(identity);
  if (!row) {
    row = { frame, selfUs: 0, inclusiveUs: 0, selfCount: 0, inclusiveCount: 0 };
    groups.set(identity, row);
  }
  return row;
}

function readStack(target, rootId, lookup, parents) {
  const frames = [];
  let node = target;
  for (let depth = 0; depth < maxDepth && lookup.has(node); depth++) {
    frames.push(lookup.get(node));
    if (node === rootId) return frames;
    node = parents.get(node);
  }
  throw invalidProfile();
}

function rank(groups) {
  return [...groups.entries()].sort((left, right) => right[1].selfUs - left[1].selfUs ||
    right[1].inclusiveUs - left[1].inclusiveUs || codepointCompare(left[0], right[0]));
}

function rowMetrics(row) {
  return {
    selfWeight: measured(row.selfUs / 1000, 'ms', 'cdp-time-deltas-self', row.selfCount),
    inclusiveWeight: measured(row.inclusiveUs / 1000, 'ms', 'cdp-time-deltas-inclusive-once-per-sample', row.inclusiveCount),
    selfSamples: measured(row.selfCount, 'count', 'cdp-sampled-leaf-count'),
    inclusiveSamples: measured(row.inclusiveCount, 'count', 'cdp-sampled-stack-count'),
  };
}

export function unavailableCpu(targetId, reason, raw = undefined) {
  return { raw, observations: [], clocks: [], coverage: {
    ...unavailableScope, sourceId: cpuSource, adapterVersion: cpuVersion, scope: { targetId },
    reasons: [reason], limits: { samplingIntervalUs: cpuSampleIntervalUs },
  } };
}

export function normalizeCpuProfile(runId, raw, { targetId, isolateId, origin, stable, scripts }) {
  if (!raw) return unavailableCpu(targetId, 'The main isolate did not return a CPU profile');
  const { startTime, endTime, nodes, samples, timeDeltas } = raw;
  if (!stable) return unavailableCpu(targetId, 'The main target or isolate changed during profiling', raw);
  if (!Number.isFinite(startTime) || !Number.isFinite(endTime) || endTime <= startTime ||
      !Array.isArray(nodes) || !nodes.length || nodes.length > maxNodes || !Array.isArray(samples) ||
      !samples.length || samples.length > maxSamples || !Array.isArray(timeDeltas) || timeDeltas.length !== samples.length) {
    return unavailableCpu(targetId, 'The CPU profile violated its sampling or shape bounds', raw);
  }

  let totalUs = 0;
  let specialUs = 0;
  const functions = new Map();
  const stacks = new Map();
  try {
    const { byId, parents } = parentsFor(nodes, origin, scripts);
    const cache = new Map();
    for (const id of byId.keys()) cache.set(id, readStack(id, nodes[0].id, byId, parents));
    for (const [index, nodeId] of samples.entries()) {
      const dt = timeDeltas[index];
      const frames = cache.get(nodeId);
      if (!Number.isSafeInteger(dt) || dt < 0 || !frames) throw invalidProfile();
      totalUs += dt;
      const leaf = frames[0];
      if (leaf.special) specialUs += dt;
      const self = addMetricRow(functions, leaf.key, leaf);
      self.selfUs += dt;
      self.selfCount += 1;
      const distinct = new Set();
      for (const frame of frames) {
        if (distinct.has(frame.key)) continue;
        distinct.add(frame.key);
        const row = addMetricRow(functions, frame.key, frame);
        row.inclusiveUs += dt;
        row.inclusiveCount += 1;
      }
      const series = stacks.get(nodeId) ?? { count: 0, weight: 0, frames };
      series.count += 1;
      series.weight += dt;
      stacks.set(nodeId, series);
    }
  } catch {
    return unavailableCpu(targetId, 'The CPU profile contained invalid sample weights or stack links', raw);
  }
  const durationUs = endTime - startTime;
  if (!totalUs || totalUs > durationUs + 1) return unavailableCpu(targetId, 'The CPU sample weights exceeded the recorded native window', raw);

  const droppedCount = Math.max(0, functions.size - maxGroups) + Math.max(0, stacks.size - maxGroups);
  const clockId = 'cdp-cpu-native';
  const context = { clockId, targetId, threadId: 'isolate-' + isolateId };
  const time = { startMs: 0, endMs: durationUs / 1000 };
  const sourceRefs = [{ artifactId: cpuArtifactId(runId) }];
  const common = { kind: 'cpu-sample-group', sourceId: cpuSource, context, ...time, sourceRefs };
  const functionRows = rank(functions).slice(0, maxGroups).map(([identity, row]) => {
    const { label, key: _key, generatedPath, generatedLine, generatedColumn, scriptId, special, scriptIdentity } = row.frame;
    return {
      ...common, id: observationId(runId, cpuSource, ['function', identity]), metrics: rowMetrics(row), label,
      data: { profileRole: 'function', ...(generatedPath ? { generatedPath } : {}), generatedLine, generatedColumn,
        ...(scriptId === undefined ? {} : { scriptId }), ...scriptIdentity, special },
    };
  });
  const stackRows = [...stacks.entries()].sort((left, right) => right[1].weight - left[1].weight || left[0] - right[0])
    .slice(0, maxGroups).map(([nodeId, row]) => {
      const labels = row.frames.slice(0, 8).map(frame => frame.label?.slice(0, 48) ?? '(anonymous)');
      return {
        ...common, id: observationId(runId, cpuSource, ['stack', nodeId]), metrics: {
          selfWeight: measured(row.weight / 1000, 'ms', 'cdp-time-deltas-stack', row.count),
          selfSamples: measured(row.count, 'count', 'cdp-sampled-stack-count'),
        }, data: { profileRole: 'stack', stackFrames: JSON.stringify(labels), stackDepth: row.frames.length,
          special: row.frames[0].special },
      };
    });
  const observations = [...functionRows, ...stackRows];
  return { raw, observations, clocks: [{ clockId, nativeUnit: 'us', status: 'verified', method: 'cdp-profiler-profile-clock', captureStartNative: startTime }],
    coverage: { sourceId: cpuSource, adapterVersion: cpuVersion, status: droppedCount ? 'partial' : 'complete',
      scope: { targetId, threadId: context.threadId }, observedCount: observations.length, droppedCount,
      interval: { clockId, ...time }, reasons: droppedCount ? ['The normalized group budget was reached'] : [],
      limits: { ...(scripts && { staticOriginHash: semanticHash(origin) }), samplingIntervalUs: cpuSampleIntervalUs, samples: samples.length, sampledUs: totalUs,
        gapUs: Math.max(0, durationUs - totalUs), specialUs } },
  };
}

export function cpuIsStack(item) {
  return item.sourceId === cpuSource && item.data?.profileRole === 'stack';
}
