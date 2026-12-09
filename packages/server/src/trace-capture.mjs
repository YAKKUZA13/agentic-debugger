import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { lstat, realpath, rename, rm, statfs } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Readable, Transform, Writable } from 'node:stream';
import { createGunzip, createGzip } from 'node:zlib';
import { CDPSessionEvent } from 'puppeteer-core';
import parserStream from 'stream-json';

import { cpuCaptureProfile } from './cpu-profile.mjs';

const MiB = 1024 * 1024;
export const directTraceProfile = 'cdp-full';
export const directTraceVersion = 'cdp-renderer-json-v1';
export const baselineProfile = 'baseline';
export const baselineProfileVersion = 'browser-observers-v1';
export const tracePartialName = 'trace.partial.json.gz';
const categories = Object.freeze([
  'blink.user_timing', 'devtools.timeline', 'disabled-by-default-devtools.timeline',
  'disabled-by-default-devtools.timeline.frame', 'disabled-by-default-v8.cpu_profiler', 'v8',
]);

// IDs and policy are immutable for registered attempts. Incompatible policy changes need a new ID.
function profile(version, purpose, includedCategories, cpuSampling, maxDurationMs, browserBufferKb, inputMiB, spoolMiB) {
  return Object.freeze({ version, purpose, scope: 'browser-global-renderer-categories', capability: 'cdpTrace',
    categories: Object.freeze(includedCategories), cpuSampling, gpuSampling: false, maxDurationMs,
    browserBufferKb, totalInputBytes: inputMiB * MiB, maxSpoolBytes: spoolMiB * MiB });
}

export const traceProfiles = Object.freeze({
  [directTraceProfile]: profile(directTraceVersion, 'legacy renderer diagnostics', categories, true, null, 32768, 96, 64),
  'trace-interaction-v1': profile('trace-interaction-v1', 'interaction and renderer tasks', [categories[0], categories[2]], false, 5000, 8192, 16, 8),
  'trace-layout-v1': profile('trace-layout-v1', 'renderer layout', categories.slice(0, 2), false, 5000, 16384, 32, 16),
  'trace-gc-v1': profile('trace-gc-v1', 'renderer GC investigation', [categories[0], 'v8', 'disabled-by-default-v8.gc'],
    false, 5000, 8192, 16, 8),
});
export const isDirectTrace = mode => Object.hasOwn(traceProfiles, mode);
export const captureModes = ['standard', 'extended', ...Object.keys(traceProfiles), baselineProfile, cpuCaptureProfile];
export function tracePolicyFingerprint(mode) {
  if (!isDirectTrace(mode)) return undefined;
  return 'trace-' + createHash('sha256').update(JSON.stringify({ transport, traceConfig, ...defaults, ...traceProfiles[mode] })).digest('hex');
}
export const capturesTrace = mode => mode === 'standard' || mode === 'extended' || isDirectTrace(mode);
const transport = Object.freeze({ transferMode: 'ReturnAsStream', streamFormat: 'json', bufferUsageReportingInterval: 250 });
const traceConfig = Object.freeze({ recordMode: 'recordUntilFull', excludedCategories: Object.freeze(['*']) });
const defaults = Object.freeze({
  browserBufferKb: 32 * 1024, bufferStopFraction: 0.95, totalInputBytes: 96 * MiB,
  maxSpoolBytes: 64 * MiB, maxEvents: 1_000_000, reserveDiskBytes: 8 * MiB, minSpoolBytes: MiB,
  startMs: 8_000, categoryProbeMs: 1_200, finalizeMs: 12_000, drainMs: 16_000, validateMs: 12_000, cleanupMs: 2_000,
  readSize: 256 * 1024,
});

function failure(code, message, traceReason) {
  return Object.assign(new Error(message), { code, traceReason });
}

function boundaryError(error) {
  if (error?.name === 'TimeoutError') return failure('TIMEOUT', 'A trace phase exceeded its deadline.');
  if (error?.name === 'AbortError') return failure('CANCELLED', 'Trace capture was cancelled.');
  if (error?.code === 'ENOSPC' || error?.code === 'EDQUOT') return failure('LIMIT_EXCEEDED', 'Trace storage ran out of capacity.', 'disk-quota');
  return error;
}

async function bounded(task, timeoutMs, signal, message) {
  signal?.throwIfAborted();
  let deadline;
  let abort;
  try {
    return await Promise.race([
      Promise.resolve().then(task),
      new Promise((_, reject) => {
        deadline = setTimeout(() => reject(failure('TIMEOUT', message)), timeoutMs);
        abort = () => reject(signal.reason);
        signal?.addEventListener('abort', abort, { once: true });
      }),
    ]);
  } finally {
    clearTimeout(deadline);
    signal?.removeEventListener('abort', abort);
  }
}

function* descriptorFields(bytes) {
  let offset = 0;
  function readVarint() {
    let value = 0;
    for (let shift = 0; shift <= 28 && offset < bytes.length; shift += 7) {
      const byte = bytes[offset++];
      value += (byte & 127) * 2 ** shift;
      if (byte < 128 && value <= 0xffffffff) return value;
    }
    throw new Error('Invalid trace category descriptor');
  }
  while (offset < bytes.length) {
    const tag = readVarint();
    if (tag < 8 || tag % 8 !== 2) throw new Error('Invalid trace category descriptor');
    const length = readVarint();
    if (length > bytes.length - offset) throw new Error('Truncated trace category descriptor');
    yield [Math.floor(tag / 8), bytes.subarray(offset, offset + length)];
    offset += length;
  }
}

function descriptorCategories(descriptor) {
  if (typeof descriptor !== 'string' || descriptor.length > 128 * 1024 || descriptor.length % 4 !== 0 ||
      !/^[A-Za-z0-9+/]+={0,2}$/.test(descriptor)) return undefined;
  // Perfetto TrackEventDescriptor.available_categories and TrackEventCategory.name both use field 1.
  const names = new Set();
  for (const [field, category] of descriptorFields(Buffer.from(descriptor, 'base64'))) {
    if (field !== 1) continue;
    for (const [entry, value] of descriptorFields(category)) {
      if (entry === 1 && value.length > 0 && value.length <= 256) names.add(value.toString('utf8'));
    }
  }
  return names.size ? names : undefined;
}

async function safeDirectory(path, root) {
  const directory = dirname(resolve(path));
  const base = await realpath(root);
  const expected = join(base, 'runs', relative(join(root, 'runs'), directory));
  const actual = await realpath(directory);
  if (actual !== expected || !actual.startsWith(`${join(base, 'runs')}${sep}`) ||
    !(await lstat(directory)).isDirectory() || (await lstat(directory)).isSymbolicLink()) {
    throw failure('UNSAFE_ARTIFACT', 'The trace directory escaped the run store.');
  }
  return directory;
}

function compressedBudget(max, stats) {
  return new Transform({ transform(chunk, _encoding, done) {
    if (stats.compressedBytes + chunk.length > max) {
      done(failure('LIMIT_EXCEEDED', 'The compressed trace exceeded its spool budget.', 'spool-limit'));
      return;
    }
    stats.compressedBytes += chunk.length;
    done(null, chunk);
  } });
}

async function metadata(path, maximum, signal) {
  const info = await lstat(path);
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || info.size > maximum) {
    throw failure('UNSAFE_ARTIFACT', 'The staged trace is not a regular bounded file.');
  }
  const digest = createHash('sha256');
  let bytes = 0;
  for await (const chunk of createReadStream(path, { signal })) {
    bytes += chunk.length;
    if (bytes > maximum) throw failure('LIMIT_EXCEEDED', 'The staged trace grew during validation.');
    digest.update(chunk);
  }
  return { bytes, sha256: digest.digest('hex') };
}

async function validate(path, limits, signal) {
  let depth = 0;
  let root = false;
  let events = 0;
  let traceKey = '';
  let pendingTraceArray = false;
  let traceArray = false;
  let seenTraceArray = false;
  const parser = parserStream({ packKeys: false, packStrings: false, packNumbers: false });
  const count = new Writable({ objectMode: true, write(token, _encoding, done) {
    try {
      if (!root) {
        if (token.name !== 'startObject') throw failure('UNSAFE_ARTIFACT', 'Trace JSON root is not an object.');
        root = true;
      }
      if (pendingTraceArray) {
        if (token.name !== 'startArray' || seenTraceArray) {
          throw failure('UNSAFE_ARTIFACT', 'Trace events do not form one top-level array.');
        }
        pendingTraceArray = false;
        seenTraceArray = traceArray = true;
      } else if (traceArray && depth === 2) {
        if (token.name === 'endArray') traceArray = false;
        else if (token.name !== 'startObject') throw failure('UNSAFE_ARTIFACT', 'A trace event is not an object.');
        else if (++events > limits.maxEvents) throw failure('LIMIT_EXCEEDED', 'The trace exceeded its event budget.');
      }
      if (token.name === 'startArray' || token.name === 'startObject') depth++;
      if (token.name === 'endArray' || token.name === 'endObject') depth--;
      if (depth > 128) throw failure('LIMIT_EXCEEDED', 'The trace exceeded its JSON nesting budget.');
      if (depth === 1) {
        if (token.name === 'startKey') traceKey = '';
        if (token.name === 'stringChunk') traceKey = (traceKey + token.value.slice(0, 12)).slice(0, 12);
        if (token.name === 'endKey') pendingTraceArray = traceKey === 'traceEvents';
      }
      done();
    } catch (error) { done(error); }
  } });
  try { await pipeline(createReadStream(path), createGunzip(), parser, count, { signal }); }
  catch (error) {
    if (signal.aborted) throw boundaryError(signal.reason);
    if (error.code === 'LIMIT_EXCEEDED' || error.code === 'UNSAFE_ARTIFACT') throw error;
    throw failure('UNSAFE_ARTIFACT', 'The captured trace JSON or gzip is truncated or malformed.', 'invalid-json-or-gzip');
  }
  if (!events) throw failure('UNSAFE_ARTIFACT', 'Chrome did not return any trace events.');
  return events;
}

export function createTraceCoordinator({ session, root, limits: overrides = {}, diskStats = statfs }) {
  let leased = false;
  let unusable = false;
  let discoveredCategories;

  function claim() {
    if (unusable) throw failure('BROWSER_DISCONNECTED', 'Previous trace cleanup left an uncertain browser state.');
    if (leased) throw failure('BUSY', 'The owned browser already has an active trace.');
    leased = true;
    return () => { leased = false; };
  }

  function direct(path, storeQuotaBytes, auditPhase = (_name, task) => task(), mode = directTraceProfile) {
    if (!isDirectTrace(mode)) throw failure('INVALID_ARGUMENT', 'Unknown direct trace profile.');
    const policy = traceProfiles[mode];
    const limits = { ...defaults, ...policy, ...overrides };
    const adaptive = mode !== directTraceProfile;
    const release = claim();
    const disrupted = new AbortController();
    const overflow = new AbortController();
    const stats = { backend: 'cdp', version: policy.version, status: 'partial',
      categories: [...policy.categories], bufferKb: limits.browserBufferKb, bufferStopFraction: limits.bufferStopFraction,
      phaseMs: {}, streamBytes: 0, compressedBytes: 0, readCalls: 0, peakServerRssBytes: process.memoryUsage.rss() };
    const sampleRss = () => { stats.peakServerRssBytes = Math.max(stats.peakServerRssBytes, process.memoryUsage.rss()); };
    const monitor = setInterval(sampleRss, 100).unref();
    let cdp;
    let pending = false;
    let resolveCompletion;
    let awaitingCompletion = false;
    let spool;
    let staged;
    let startError;
    let activeAt;
    let windowTimer;
    let finishPromise;
    let callerSignal;
    let onCallerAbort;
    function stop(windowEnd = 'workload-end') {
      return finishPromise ??= Promise.resolve().then(() => finish(windowEnd));
    }
    const completion = new Promise(resolveEnd => { resolveCompletion = resolveEnd; });
    const onComplete = event => {
      if (awaitingCompletion) resolveCompletion(event);
    };
    const onDisconnect = () => {
      disrupted.abort(failure('BROWSER_DISCONNECTED', 'Chrome disconnected during tracing.'));
      if (activeAt !== undefined) void stop('upstream-disconnect');
    };
    const onUsage = event => {
      const fraction = Math.max(event.percentFull ?? 0, event.value ?? 0);
      if (Number.isFinite(fraction)) {
        stats.peakBufferFraction = Math.max(stats.peakBufferFraction ?? 0, fraction);
        if (fraction >= limits.bufferStopFraction) {
          overflow.abort(failure('LIMIT_EXCEEDED', 'Chrome trace buffer approached capacity.', 'buffer-pressure'));
          if (activeAt !== undefined) void stop('buffer-pressure');
        }
      }
      if (Number.isSafeInteger(event.eventCount) && event.eventCount >= 0) {
        stats.peakReportedBufferEvents = Math.max(stats.peakReportedBufferEvents ?? 0, event.eventCount);
      }
    };

    async function phase(name, task) {
      const started = performance.now();
      try { return await auditPhase(name, task); }
      finally { stats.phaseMs[name] = performance.now() - started; sampleRss(); }
    }

    async function start(signal) {
      try {
        await phase('prepare', () => bounded(async () => {
          const directory = await safeDirectory(path, root);
          const free = await diskStats(directory, { bigint: true });
          const freeBytes = Number(free.bsize * free.bavail);
          spool = Math.min(limits.maxSpoolBytes, storeQuotaBytes, freeBytes - limits.reserveDiskBytes);
          if (!Number.isSafeInteger(spool) || spool < limits.minSpoolBytes) {
            throw failure('LIMIT_EXCEEDED', 'The trace store has insufficient free space or quota.', 'disk-headroom');
          }
          stats.spoolLimitBytes = spool;
          staged = join(directory, `.tmp-${randomUUID()}`);
        }, limits.startMs, signal, 'The trace store could not be prepared before its deadline.'));
        await phase('start', async () => {
          cdp = await bounded(session, limits.startMs, signal, 'The Chrome trace endpoint did not become ready.');
          cdp.on('Tracing.bufferUsage', onUsage);
          cdp.on('Tracing.tracingComplete', onComplete);
          cdp.on(CDPSessionEvent.Disconnected, onDisconnect);
          const currentSignal = signal ? AbortSignal.any([signal, disrupted.signal]) : disrupted.signal;
          if (!discoveredCategories) {
            const probe = command => bounded(() => cdp.send(command), limits.categoryProbeMs, currentSignal,
              'Chrome did not list trace categories before its deadline.');
            try {
              const { categories: available } = await probe('Tracing.getCategories');
              if (Array.isArray(available) && available.length && available.every(name => typeof name === 'string')) {
                discoveredCategories = { names: new Set(available), method: 'getCategories' };
              }
            } catch {
              currentSignal.throwIfAborted();
            }
            if (!discoveredCategories) {
              try {
                const { descriptor } = await probe('Tracing.getTrackEventDescriptor');
                const names = descriptorCategories(descriptor);
                if (names) discoveredCategories = { names, method: 'getTrackEventDescriptor' };
              } catch {
                currentSignal.throwIfAborted();
                // A failed probe leaves discovery unavailable and can recover on a later capture.
              }
            }
          }
          const seen = policy.categories.filter(name => discoveredCategories?.names.has(name));
          const missing = policy.categories.filter(name => !discoveredCategories?.names.has(name));
          stats.categoryDiscovery = discoveredCategories ? { count: discoveredCategories.names.size,
            method: discoveredCategories.method, configuredSeen: seen, missing }
            : { status: 'unavailable' };
          if (adaptive && missing.length) {
            throw failure('CAPTURE_FAILED', 'The trace category probe did not confirm the requested profile.',
              discoveredCategories ? 'unsupported-category' : 'category-probe-unavailable');
          }
          await bounded(() => {
            pending = true;
            return cdp.send('Tracing.start', { ...transport,
              traceConfig: { ...traceConfig, traceBufferSizeInKb: limits.browserBufferKb, includedCategories: [...policy.categories] } });
          }, limits.startMs, currentSignal, 'Chrome did not acknowledge trace start.');
        });
        activeAt = performance.now();
        if (adaptive) {
          windowTimer = setTimeout(() => void stop('duration-limit'), limits.maxDurationMs).unref();
          callerSignal = signal;
          onCallerAbort = () => void stop('cancelled');
          if (signal?.aborted) onCallerAbort();
          else signal?.addEventListener('abort', onCallerAbort, { once: true });
        }
        if (overflow.signal.aborted) void stop('buffer-pressure');
      } catch (error) { startError = boundaryError(error); throw startError; }
    }

    async function* read(handle, signal) {
      for (;;) {
        stats.readCalls++;
        const reply = await bounded(() => cdp.send('IO.read', { handle, size: limits.readSize }), limits.drainMs, signal,
          'Chrome stopped responding during trace reads.');
        if (typeof reply?.data !== 'string' || typeof reply.eof !== 'boolean' ||
            (reply.base64Encoded !== undefined && typeof reply.base64Encoded !== 'boolean')) {
          throw failure('CAPTURE_FAILED', 'Chrome returned an invalid trace stream chunk.', 'invalid-stream');
        }
        // CDP already materializes the reply. Bound our own decode and gzip input separately.
        const encoding = reply.base64Encoded ? 'base64' : 'utf8';
        const bytes = Buffer.byteLength(reply.data, encoding);
        stats.streamBytes += bytes;
        if (stats.streamBytes > limits.totalInputBytes || bytes > limits.readSize) {
          throw failure('LIMIT_EXCEEDED', 'The trace stream exceeded its byte budget.', 'stream-limit');
        }
        if ((reply.base64Encoded && (reply.data.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(reply.data))) ||
            (!bytes && !reply.eof)) {
          throw failure('CAPTURE_FAILED', 'Chrome returned an invalid trace stream chunk.', 'invalid-stream');
        }
        const chunk = Buffer.from(reply.data, encoding);
        yield chunk;
        if (reply.eof) return;
      }
    }

    function closeStream(handle) {
      return phase('closeStream', () => bounded(() => cdp.send('IO.close', { handle }), limits.cleanupMs,
        disrupted.signal, 'Chrome did not close the trace stream.'));
    }

    async function finish(windowEnd) {
      clearTimeout(windowTimer);
      callerSignal?.removeEventListener('abort', onCallerAbort);
      if (activeAt !== undefined) {
        stats.windowEnd = windowEnd;
        stats.activeMs = performance.now() - activeAt;
      }
      let handle;
      let closingStream = false;
      let failed = startError;
      const startPhase = stats.phaseMs.start === undefined ? 'prepare' : 'start';
      let failedPhase = startPhase;
      try {
        if (!pending) return stats;
        failedPhase = 'finalize';
        const event = await phase('finalize', () => bounded(async () => {
          awaitingCompletion = true;
          await cdp.send('Tracing.end');
          return completion;
        }, limits.finalizeMs, disrupted.signal, 'Chrome did not finalize the trace before its deadline.'));
        pending = false;
        handle = event.stream;
        if (typeof handle !== 'string' || !handle) {
          unusable = true;
          throw failure('CAPTURE_FAILED', 'Chrome did not provide a trace stream.', 'invalid-stream');
        }
        failedPhase = 'stream';
        const drain = AbortSignal.any([AbortSignal.timeout(limits.drainMs), disrupted.signal]);
        await phase('streamDrainAndGzip', () => pipeline(Readable.from(read(handle, drain)), createGzip({ level: 1 }),
          compressedBudget(spool, stats), createWriteStream(staged, { flags: 'wx', mode: 0o600 }), { signal: drain }));
        failedPhase = 'closeStream';
        closingStream = true;
        await closeStream(handle);
        handle = undefined;
        failedPhase = 'stream';
        if (event.dataLossOccurred || overflow.signal.aborted) {
          throw overflow.signal.reason ??
            failure('LIMIT_EXCEEDED', 'Chrome reported an incomplete trace buffer.', 'buffer-data-loss');
        }
        if (failed) throw failed;
        failedPhase = 'validate';
        const validation = AbortSignal.timeout(limits.validateMs);
        const verified = await phase('validate', async () => {
          stats.eventCount = await validate(staged, limits, validation);
          return metadata(staged, spool, validation);
        });
        failedPhase = 'commit';
        await phase('commit', async () => {
          await safeDirectory(path, root);
          await rename(staged, path);
        });
        stats.artifact = verified;
        stats.status = 'complete';
      } catch (error) {
        failed ??= boundaryError(error);
      } finally {
        if (pending || disrupted.signal.aborted || (handle && closingStream)) unusable = true;
        if (handle && closingStream) stats.cleanupIncomplete = true;
        if (handle && !closingStream) {
          try {
            await closeStream(handle);
          } catch (error) { unusable = true; failed ??= boundaryError(error); stats.cleanupIncomplete = true; }
        }
        if (failed && staged && stats.status !== 'complete') {
          try {
            const partial = await metadata(staged, spool, AbortSignal.timeout(limits.cleanupMs));
            await safeDirectory(path, root);
            await rename(staged, join(dirname(path), tracePartialName));
            stats.quarantine = partial;
          } catch { await rm(staged, { force: true }).catch(() => {}); }
        }
        if (failed) {
          stats.status = 'partial';
          stats.errorCode = /^[A-Z][A-Z_]{3,30}$/.test(failed.code) ? failed.code : 'CAPTURE_FAILED';
          stats.failedPhase = startError ? startPhase : failedPhase;
          stats.reason = failed.traceReason ?? (failed.code === 'TIMEOUT' ? 'phase-timeout'
            : failed.code === 'BROWSER_DISCONNECTED' ? 'upstream-disconnect'
            : failed.code === 'CANCELLED' ? 'cancelled'
            : failed.code === 'UNSAFE_ARTIFACT' ? 'invalid-artifact'
            : failedPhase === 'stream' ? 'stream-io' : 'capture-failure');
        }
        if (unusable) stats.requiresBrowserClose = true;
        cdp?.off('Tracing.bufferUsage', onUsage);
        cdp?.off('Tracing.tracingComplete', onComplete);
        cdp?.off(CDPSessionEvent.Disconnected, onDisconnect);
        clearInterval(monitor);
        sampleRss();
        release();
      }
      return stats;
    }

    return { start, finish: stop, stopSignal: AbortSignal.any([overflow.signal, disrupted.signal]) };
  }

  return { claim, direct };
}
