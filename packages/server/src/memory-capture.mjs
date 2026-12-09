import { createHash, randomUUID } from 'node:crypto';
import { closeSync, createReadStream, openSync, writeSync } from 'node:fs';
import { lstat, realpath, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { Writable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { pipeline } from 'node:stream/promises';
import parserStream from 'stream-json';
import { DebuggerError, errorEnvelope } from './errors.mjs';
import { collectScriptIdentities } from './cpu-profile.mjs';
import { allocationLimits, allocationPreflight } from './memory-contract.mjs';
import { allocationError, allocationFailure, normalizeAllocation, validateAllocation } from './allocation-profile.mjs';
export { summarizeAllocation } from './allocation-profile.mjs';

const count = number => Number.isSafeInteger(number) && number >= 0;
const captureLimit = captureBoundary => Object.assign(new DebuggerError('LIMIT_EXCEEDED'), { captureBoundary });
const bad = () => new DebuggerError('CAPTURE_FAILED');

async function bounded(fn, ms, parent) {
  const timer = AbortSignal.timeout(ms);
  const signal = parent ? AbortSignal.any([parent, timer]) : timer;
  signal.throwIfAborted();
  const deferred = Promise.withResolvers();
  const abort = () => deferred.reject(signal.reason);
  signal.addEventListener('abort', abort, { once: true });
  try { return await Promise.race([Promise.resolve().then(fn), deferred.promise]); }
  finally { signal.removeEventListener('abort', abort); }
}

async function validateSnapshot(path, signal) {
  const expected = new Map([['snapshot', 'startObject'], ['nodes', 'startArray'], ['edges', 'startArray'], ['strings', 'startArray']]);
  const required = new Set(expected.keys());
  let depth = 0;
  let root = false;
  let key = '';
  let pending;
  const shape = new Writable({ objectMode: true, write(token, _encoding, done) {
    if (!root) {
      if (token.name !== 'startObject') return done(new DebuggerError('UNSAFE_ARTIFACT'));
      root = true;
    }
    if (pending) {
      if (token.name !== expected.get(pending) || !required.delete(pending)) return done(new DebuggerError('UNSAFE_ARTIFACT'));
      pending = undefined;
    }
    if (token.name === 'startArray' || token.name === 'startObject') depth++;
    if (token.name === 'endArray' || token.name === 'endObject') depth--;
    if (depth > 64) return done(new DebuggerError('LIMIT_EXCEEDED'));
    if (depth === 1) {
      if (token.name === 'startKey') key = '';
      if (token.name === 'stringChunk') key = (key + token.value.slice(0, 12)).slice(0, 12);
      if (token.name === 'endKey' && expected.has(key)) pending = key;
    }
    done();
  } });
  try {
    await pipeline(createReadStream(path), parserStream({ packKeys: false, packStrings: false, packNumbers: false }), shape,
      { signal: AbortSignal.any([signal, AbortSignal.timeout(12000)]) });
  } catch (error) {
    signal.throwIfAborted();
    if (error.code === 'LIMIT_EXCEEDED') throw error;
    throw new DebuggerError('UNSAFE_ARTIFACT');
  }
  if (required.size) throw new DebuggerError('UNSAFE_ARTIFACT');
}

async function checkStageDirectory(file) {
  const directory = dirname(file);
  const entry = await lstat(directory);
  if (!entry.isDirectory() || entry.isSymbolicLink() || await realpath(directory) !== directory) {
    throw new DebuggerError('UNSAFE_ARTIFACT');
  }
}

function safeCounters(result, names) {
  return Object.fromEntries(names.filter(name => count(result?.[name])).map(name => [name, result[name]]));
}

export async function collectMainMemory({ args, signal, cdp, send, close, document, sessionTarget, paths, prepare, perform, checkPredicate, phase, preflight, buildPin, buildMonitor }) {
  const staged = [];
  const namespace = randomUUID();
  let activeOperation = false;
  let enabled = false;
  let initial;
  const notes = ['JS heap and DOM counters are scoped to the managed main renderer. Native, WASM and GPU memory have no attribution in this workflow.',
    'Heap snapshot collection can trigger GC. Explicit GC does not guarantee reclamation. Collect outside the main timing series.'];

  async function identity(parent = signal) {
    const { id } = await bounded(() => send('Runtime.getIsolateId'), 1500, parent);
    const { documentId, navigationEpoch } = await bounded(document, 1500, parent);
    if (typeof id !== 'string' || id.length > 128 || typeof documentId !== 'string' || documentId.length > 128) {
      throw new DebuggerError('UNSUPPORTED_CAPABILITY');
    }
    return { isolateId: id, documentId, navigationEpoch, targetId: sessionTarget };
  }

  function sameScope(scope) {
    return initial?.isolateId === scope.isolateId && initial?.documentId === scope.documentId && initial?.targetId === scope.targetId;
  }

  async function counters() {
    const heap = await bounded(() => send('Runtime.getHeapUsage'), 1200, signal).catch(() => undefined);
    const dom = await bounded(() => send('Memory.getDOMCounters'), 1200, signal).catch(() => undefined);
    signal.throwIfAborted();
    return { jsHeap: safeCounters(heap, ['usedSize', 'totalSize']), dom: safeCounters(dom, ['documents', 'nodes', 'jsEventListeners']) };
  }

  async function checkScope(parent) {
    if (!sameScope(await identity(parent))) throw new DebuggerError('STALE_PAGE');
  }

  async function waitForReadiness(gate, initialPageErrors) {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(gate.timeoutMs)]);
    let stableSince;
    while (true) {
      await checkScope(deadline);
      let passed = true;
      for (const predicate of gate.predicates) {
        if (!await bounded(() => checkPredicate(predicate, initialPageErrors), gate.timeoutMs, deadline)) {
          passed = false;
          break;
        }
      }
      if (passed) {
        stableSince ??= performance.now();
        if (performance.now() - stableSince >= gate.stableMs) {
          await checkScope(deadline);
          return;
        }
      } else stableSince = undefined;
      try { await delay(40, undefined, { signal: deadline }); }
      catch (error) { deadline.throwIfAborted(); throw error; }
    }
  }

  async function snapshot(stage) {
    phase('capture');
    const scope = await identity();
    if (!sameScope(scope)) throw new DebuggerError('STALE_PAGE');
    if (args.gc === 'explicit-before-each') {
      activeOperation = true;
      await bounded(() => send('HeapProfiler.collectGarbage'), 5000, signal);
      activeOperation = false;
    }
    const measurements = await counters();
    const path = paths[stage];
    await checkStageDirectory(path);
    const f = openSync(path, 'wx', 0o600);
    const digest = createHash('sha256');
    const failed = new AbortController();
    let bytes = 0;
    let chunks = 0;
    const chunk = ({ chunk: text }) => {
      if (failed.signal.aborted || signal.aborted) return;
      try {
        if (typeof text !== 'string' || text.length > 2 * 1024 * 1024) throw captureLimit('capture-chunk-bytes');
        const data = Buffer.from(text, 'utf8');
        if (bytes + data.length > paths.snapshotBytes) throw captureLimit('capture-raw-bytes');
        let offset = 0;
        while (offset < data.length) {
          const written = writeSync(f, data, offset, data.length - offset);
          if (!written) throw bad();
          offset += written;
        }
        bytes += data.length;
        chunks++;
        digest.update(data);
      } catch (error) { failed.abort(error.code === 'ENOSPC' ? captureLimit('capture-store-space') : error); }
    };
    const started = performance.now();
    const startedAt = new Date().toISOString();
    cdp.on('HeapProfiler.addHeapSnapshotChunk', chunk);
    try {
      activeOperation = true;
      await bounded(() => send('HeapProfiler.takeHeapSnapshot', { reportProgress: false,
        captureNumericValue: false, exposeInternals: false }), 24000, AbortSignal.any([failed.signal, signal]));
      activeOperation = false;
    } finally { cdp.off('HeapProfiler.addHeapSnapshotChunk', chunk); closeSync(f); }
    await checkScope();
    if (!bytes || !chunks) throw bad();
    await validateSnapshot(path, signal);
    if ((await lstat(path)).size !== bytes) throw new DebuggerError('UNSAFE_ARTIFACT');
    staged.push({ stage, kind: 'heap-snapshot', bytes, sha256: digest.digest('hex'), scope, namespace,
      counters: measurements, startedAt, finishedAt: new Date().toISOString(), milliseconds: performance.now() - started, chunks,
      gcPolicy: args.gc === 'explicit-before-each' ? 'explicit-plus-snapshot-collection' : 'snapshot-collection' });
    await paths.checkpoint(staged.at(-1));
  }

  async function sample() {
    let stage = 'preflight';
    let reason = 'target-preflight-failed';
    let deadline;
    let committed;
    let summary;
    let failure;
    let uncertain = false;
    let buildStart;
    const enter = (next, defaultReason, jobPhase, limit) => {
      stage = next;
      reason = defaultReason;
      deadline = limit;
      phase(jobPhase);
    };
    const failureFor = error => {
      const result = allocationFailure(error, args, stage, reason, committed ? [committed.artifactId] : []);
      if (result.code === 'TIMEOUT' && deadline !== undefined) result.limit = deadline;
      return result;
    };
    try {
      phase('preflight');
      const durationMs = args.scenario.measurement.maxCaptureMs;
      const plan = allocationPreflight({ ...args, durationMs }, paths.sampleBytes);
      if (plan.violation) throw allocationError(stage, plan.violation.reason, 'LIMIT_EXCEEDED', {
        limit: plan.violation.limit, observed: plan.violation.observed,
      });
      if (args.scenario.measurement.frames) throw allocationError(stage, 'timing-profile-conflict', 'INVALID_ARGUMENT');
      await preflight?.();
      uncertain = true;
      await prepare(args.scenario, signal);
      uncertain = false;
      initial = await identity();

      try { buildStart = buildMonitor?.begin(); } catch { /* Sampling remains available without build proof. */ }
      enter('start', 'sampling-start-failed', 'capture', allocationLimits.startMs);
      uncertain = true;
      await bounded(() => send('HeapProfiler.enable'), allocationLimits.startMs, signal);
      enabled = true;
      const withCollected = args.inclusion === 'minor-and-major';
      await bounded(() => send('HeapProfiler.startSampling', { samplingInterval: args.samplingInterval, stackDepth: 48,
        ...(withCollected && { includeObjectsCollectedByMajorGC: true, includeObjectsCollectedByMinorGC: true }),
      }), allocationLimits.startMs, signal);
      const started = performance.now();

      enter('workload', 'workload-failed', 'actions', durationMs);
      const workloadSignal = AbortSignal.any([signal, AbortSignal.timeout(durationMs)]);
      const outcome = await bounded(() => perform(args.scenario, workloadSignal), durationMs, workloadSignal);
      if (!outcome?.passed) throw allocationError(stage, 'workload-did-not-pass');
      const samplingMs = performance.now() - started;

      enter('stop', 'sampling-stop-failed', 'finalize', allocationLimits.stopMs);
      const response = await bounded(() => send('HeapProfiler.stopSampling'), allocationLimits.stopMs, signal);
      uncertain = false;

      enter('validate', 'profile-validation-failed', 'finalize');
      const scope = await identity();
      if (!sameScope(scope) || initial.navigationEpoch !== scope.navigationEpoch) {
        throw allocationError(stage, 'scope-mismatch', 'STALE_PAGE');
      }
      const validated = validateAllocation(response?.profile, plan.maxProfileBytes);
      let symbolEvidence;
      if (buildStart) {
        const scripts = await collectScriptIdentities({ frames: [...validated.descriptors.values()], isolateId: scope.isolateId,
          origin: buildPin.origin, cdp, send, close, signal });
        let end;
        try { end = buildMonitor.end(); } catch { /* An incomplete binding cannot resolve symbols. */ }
        symbolEvidence = { buildBinding: { pin: buildPin, start: buildStart, ...(end ? { end } : { mismatch: true }) },
          scripts: [...(scripts ?? [])].map(([id, { url: _url, ...identity }]) => [id, identity]) };
        buildStart = undefined;
      }
      const sampling = { inclusion: args.inclusion, samplingInterval: args.samplingInterval, samplingMs };
      const measurements = await counters();

      enter('serialize-store', 'profile-store-failed', 'finalize');
      let raw = Buffer.from(JSON.stringify({ ...validated.profile, ...(symbolEvidence && { symbolEvidence }) }), 'utf8');
      if (symbolEvidence && raw.length > plan.maxProfileBytes) raw = Buffer.from(JSON.stringify(validated.profile), 'utf8');
      if (raw.length > plan.maxProfileBytes) throw allocationError(stage, 'profile-bytes-limit', 'LIMIT_EXCEEDED', {
        limit: plan.maxProfileBytes, observed: raw.length,
      });
      await checkStageDirectory(paths.S0);
      await writeFile(paths.S0, raw, { flag: 'wx', mode: 0o600, signal });

      enter('checkpoint', 'profile-checkpoint-failed', 'finalize');
      signal.throwIfAborted();
      committed = await paths.checkpoint({ stage: 'S0', kind: 'allocation-profile', bytes: raw.length,
        sha256: createHash('sha256').update(raw).digest('hex'), scope, namespace,
        counters: measurements, sampling });

      enter('normalize', 'profile-normalization-failed', 'normalize');
      signal.throwIfAborted();
      summary = normalizeAllocation(validated, sampling);
    } catch (error) {
      failure = failureFor(error);
    }

    if (buildStart) { try { buildMonitor.end(); } catch { /* No completed profile binding. */ } }
    enter('cleanup', 'profiler-cleanup-failed', 'cleanup', allocationLimits.cleanupMs);
    try {
      if (uncertain) await bounded(close, 5000);
      else if (enabled) await bounded(() => send('HeapProfiler.disable'), allocationLimits.cleanupMs);
      signal.throwIfAborted();
    } catch (error) {
      failure ??= failureFor(error);
      if (!uncertain) await bounded(close, 5000).catch(() => {});
    }
    if (failure) throw Object.assign(new DebuggerError(failure.code), { notes, allocationFailure: failure });
    return { status: 'complete', notes, summary };
  }

  if (args.mode === 'sampling') return sample();
  const three = args.mode === 'three-snapshots';
  const started = performance.now();
  const progress = { completedLoads: 0, readinessVerified: false, postCleanupVerified: false };
  const transitions = [];
  let lifecyclePhase;
  const lifecycle = () => ({ ...progress, phase: lifecyclePhase, transitions: [...transitions], elapsedMs: performance.now() - started });
  async function enter(next) {
    lifecyclePhase = next;
    if (three) {
      transitions.push({ phase: next, elapsedMs: performance.now() - started });
      await paths.lifecycle?.(lifecycle());
    }
    signal.throwIfAborted();
  }
  async function runScenario(scenario, { cleanup = false } = {}) {
    await checkScope();
    const result = await perform(scenario, signal, { verifyAfterSettle: cleanup });
    progress.failedCheck = [...(result?.steps ?? []), ...(result?.assertions ?? [])]
      .find(check => check.status === 'fail')?.id;
    await checkScope();
    if (!result?.passed || (cleanup && !args.postCleanup && !result.assertions?.length)) throw bad();
  }
  try {
    let initialPageErrors;
    if (three) {
      await enter('reset');
      await preflight?.();
      initialPageErrors = await prepare(args.load, signal);
    }
    initial = await identity();
    if (three && args.prepare) {
      await enter('prepare');
      await runScenario(args.prepare);
    }
    if (three && args.readiness) {
      await enter('readiness');
      await waitForReadiness(args.readiness, initialPageErrors);
      progress.readinessVerified = true;
    }
    if (three) await enter('S0');
    enabled = true;
    await bounded(() => send('HeapProfiler.enable'), 2000, signal);
    await snapshot('S0');
    if (three) {
      phase('actions');
      await enter('load');
      for (let index = 0; index < args.repeats; index++) {
        await runScenario(args.load);
        progress.completedLoads++;
      }
      await enter('S1');
      await snapshot('S1');
      phase('actions');
      await enter('cleanup');
      await runScenario(args.cleanup, { cleanup: true });
      if (args.postCleanup) {
        await enter('postCleanup');
        await waitForReadiness(args.postCleanup, initialPageErrors);
        progress.postCleanupVerified = true;
      }
      await enter('S2');
      await snapshot('S2');
    }
    return { status: 'complete', notes, ...(three && { lifecycle: lifecycle() }) };
  } catch (error) {
    if (activeOperation) await bounded(close, 5000).catch(() => {});
    const failure = error.code === 'ENOSPC' ? captureLimit('capture-store-space') : error;
    const { code } = errorEnvelope(failure);
    throw Object.assign(new DebuggerError(code === 'INTERNAL' ? 'CAPTURE_FAILED' : code),
      { notes, captureBoundary: failure.captureBoundary, ...(three && lifecyclePhase && { lifecycle: lifecycle() }) });
  } finally {
    if (enabled && !activeOperation) {
      try { await bounded(() => send('HeapProfiler.disable'), 2500); }
      catch { await bounded(close, 5000).catch(() => {}); }
    }
  }
}
