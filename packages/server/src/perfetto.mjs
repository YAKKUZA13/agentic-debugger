import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { chmod, lstat, mkdir, rename, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { Readable, Transform, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { createGunzip } from 'node:zlib';
import { parse } from 'csv-parse/sync';
import { directTraceProfile, traceProfiles, isDirectTrace } from './trace-capture.mjs';
import { ownedEnvironment } from './browser.mjs';
import { measured, normalizedArtifactId, observationId } from './evidence/index.mjs';

const execute = promisify(execFile);
export const PERFETTO_VERSION = '59.1';
const SQL_VERSION = '1';
const MAX_COMPRESSED = 128 * 1024 * 1024;
const MAX_UNCOMPRESSED = 512 * 1024 * 1024;
const MAX_STDIO = 512 * 1024;
const BINARIES = {
  'win32-x64': { folder: 'windows-amd64', sha256: '3acc5aca1c764541033a82ba3bb0a47524b5c3c0aa194eea8d9a7b0cdb346bdc', bytes: 15872000, executable: 'trace_processor_shell.exe' },
  'linux-x64': { folder: 'linux-amd64', sha256: '2434129a3af4dc9e2034a476f7b76447b490975213e301769310d3bd0d5d6458', bytes: 15885448, executable: 'trace_processor_shell' },
  'darwin-arm64': { folder: 'mac-arm64', sha256: '8488edbefadfc4be152cda1d42d9bfcede8b47638295eb85eb3bad8cd148fdf4', bytes: 14376168, executable: 'trace_processor_shell' },
};
const RELEASE = `https://commondatastorage.googleapis.com/perfetto-luci-artifacts/v${PERFETTO_VERSION}`;

function failure(code, message) {
  return Object.assign(new Error(message), { code });
}

function permittedArtifact(path) {
  return lstat(path).then(file => file.isFile() && !file.isSymbolicLink() ? file : undefined, () => undefined);
}

function enforceStreamingLimit(maximum, message, hash) {
  let bytes = 0;
  return new Transform({ transform(chunk, _encoding, done) {
    bytes += chunk.length;
    if (bytes > maximum) return done(failure('LIMIT_EXCEEDED', message));
    hash?.update(chunk);
    done(null, chunk);
  } });
}

async function digest(file) {
  const hash = createHash('sha256');
  for await (const bytes of createReadStream(file)) hash.update(bytes);
  return hash.digest('hex');
}

function cache(config) {
  return join(resolve(config.storeDir ?? tmpdir()), 'dependencies', `perfetto-v${PERFETTO_VERSION}`);
}

async function safeCache(config, create = false) {
  const directory = cache(config);
  if (create) await mkdir(resolve(config.storeDir ?? tmpdir()), { recursive: true, mode: 0o700 });
  for (const path of [resolve(config.storeDir ?? tmpdir()), dirname(directory), directory]) {
    if (create && path !== resolve(config.storeDir ?? tmpdir())) {
      try { await mkdir(path, { mode: 0o700 }); }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
    }
    const entry = await lstat(path).catch(error => {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    });
    if (!entry) return undefined;
    if (!entry.isDirectory() || entry.isSymbolicLink()) throw failure('UNSAFE_ARTIFACT', 'The Perfetto dependency cache is not a regular directory.');
  }
  return directory;
}

async function verifiedBinary(config, binary) {
  const directory = await safeCache(config);
  if (!directory) return undefined;
  const path = join(directory, binary.executable);
  const file = await permittedArtifact(path);
  return file?.size === binary.bytes && await digest(path) === binary.sha256 ? path : undefined;
}

async function nativeExec(program, args, { signal, timeout = 5000, diagnostics } = {}) {
  let monitor;
  try {
    const operation = execute(program, args, { env: ownedEnvironment(), windowsHide: true,
      timeout, signal, killSignal: 'SIGKILL', maxBuffer: MAX_STDIO, encoding: 'utf8' });
    const child = operation.child;
    if (diagnostics && process.platform === 'linux' && child.pid) {
      // This samples the owned native query process, excluding descendants and brief peaks.
      diagnostics.childRssMethod = 'linux-proc-vmrss-100ms';
      const sample = async () => {
        if (child.exitCode !== null || child.signalCode !== null) return;
        const status = await readFile(`/proc/${child.pid}/status`, 'utf8').catch(() => '');
        const kb = /^VmRSS:\s+(\d+) kB$/m.exec(status)?.[1];
        if (kb && child.exitCode === null && child.signalCode === null) {
          diagnostics.peakChildRssBytes = Math.max(diagnostics.peakChildRssBytes ?? 0, Number(kb) * 1024);
        }
      };
      void sample();
      monitor = setInterval(sample, 100).unref();
    }
    return await operation;
  } catch (error) {
    if (signal?.aborted) {
      if (signal.reason?.name === 'TimeoutError' || signal.reason?.code === 'TIMEOUT') {
        throw failure('TIMEOUT', 'Perfetto did not finish within the diagnostic budget.');
      }
      throw failure('CANCELLED', 'The Perfetto operation was cancelled.');
    }
    if (error.killed) throw failure('TIMEOUT', 'Perfetto did not finish within the diagnostic budget.');
    if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw failure('LIMIT_EXCEEDED', 'Perfetto exceeded its output byte budget.');
    throw failure('TRACE_IMPORT_FAILED', 'Perfetto rejected the trace or the pinned query schema.');
  } finally { clearInterval(monitor); }
}

async function readVersion(program, signal) {
  const { stdout } = await nativeExec(program, ['--version'], { signal, timeout: 3000 });
  const match = /^Perfetto v(\d+\.\d+)(?:[-\s]|$)/.exec(stdout);
  if (match?.[1] !== PERFETTO_VERSION) throw failure('INCOMPATIBLE_BACKEND', `Use Perfetto Trace Processor v${PERFETTO_VERSION}.`);
  return match[1];
}

async function bootstrap(config, binary, signal) {
  const destination = join(await safeCache(config, true), binary.executable);
  const temporary = join(dirname(destination), `${binary.executable}-${randomUUID()}.tmp`);
  try {
    const deadline = AbortSignal.timeout(30000);
    const downloadSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
    const response = await fetch(`${RELEASE}/${binary.folder}/${binary.executable}`, { signal: downloadSignal, redirect: 'error' });
    if (!response.ok || !response.body) throw failure('DEPENDENCY_MISSING', 'The pinned Perfetto release was unavailable.');
    const hash = createHash('sha256');
    await pipeline(Readable.fromWeb(response.body), enforceStreamingLimit(binary.bytes, 'The Perfetto download exceeded its release size.', hash),
      createWriteStream(temporary, { flags: 'wx', mode: 0o600 }), { signal: downloadSignal });
    const file = await lstat(temporary);
    if (file.size !== binary.bytes || hash.digest('hex') !== binary.sha256) {
      throw failure('UNSAFE_ARTIFACT', 'The Perfetto download did not match the pinned release digest.');
    }
    await chmod(temporary, 0o700);
    await safeCache(config);
    await rename(temporary, destination);
    return destination;
  } catch (error) {
    if (signal?.aborted) throw failure('CANCELLED', 'The Perfetto download was cancelled.');
    if (typeof error.code === 'string' && ['DEPENDENCY_MISSING', 'UNSAFE_ARTIFACT', 'LIMIT_EXCEEDED'].includes(error.code)) throw error;
    throw failure('DEPENDENCY_MISSING', `Could not download Perfetto v${PERFETTO_VERSION}. Set --perfetto-path to a verified executable.`);
  } finally { await rm(temporary, { force: true }); }
}

async function resolveNative(config, { signal, download = false } = {}) {
  if (config.perfettoPath) {
    const path = resolve(config.perfettoPath);
    if (!await permittedArtifact(path)) throw failure('DEPENDENCY_MISSING', 'The configured Perfetto executable does not exist.');
    return { path, version: await readVersion(path, signal), provenance: 'owner-provided executable' };
  }
  const binary = BINARIES[`${process.platform}-${process.arch}`];
  if (!binary) throw failure('DEPENDENCY_MISSING', 'No pinned Perfetto release is available for this platform.');
  let path = await verifiedBinary(config, binary);
  if (!path && download && !config.offline && !config.readOnly) path = await bootstrap(config, binary, signal);
  if (!path) throw failure('DEPENDENCY_MISSING', `Perfetto v${PERFETTO_VERSION} is not cached. Configure --perfetto-path or permit the pinned download.`);
  return { path, version: await readVersion(path, signal), provenance: `official native release, SHA256 ${binary.sha256}` };
}

export async function perfettoPreflight(config = {}) {
  const binary = BINARIES[`${process.platform}-${process.arch}`];
  const pinnedSha256 = config.perfettoPath ? null : binary?.sha256 ?? null;
  try {
    const { path, version, provenance } = await resolveNative(config);
    return { path, pinnedSha256, backend: { status: 'available', version, provenance } };
  } catch (error) {
    const canBootstrap = !(config.offline || config.readOnly || config.perfettoPath) && Boolean(binary);
    return { path: config.perfettoPath ?? null, pinnedSha256,
      backend: { status: canBootstrap ? 'downloadable' : 'missing', reason: error.message, version: PERFETTO_VERSION } };
  }
}

export async function perfettoCapabilities(config = {}) {
  return (await perfettoPreflight(config)).backend;
}

async function validateTrace(path, signal, expected) {
  const file = await permittedArtifact(path);
  if (!file || file.size === 0) throw failure('UNSAFE_ARTIFACT', 'A regular, nonempty Chrome trace is required.');
  if (file.size > MAX_COMPRESSED) throw failure('LIMIT_EXCEEDED', 'The compressed Chrome trace exceeded 128 MiB.');
  if (expected && file.size !== expected.bytes) throw failure('UNSAFE_ARTIFACT', 'The trace size changed before import.');
  const checksum = expected && createHash('sha256');
  try {
    await pipeline(createReadStream(path), enforceStreamingLimit(MAX_COMPRESSED, 'The compressed trace exceeded 128 MiB.', checksum),
      createGunzip(),
      enforceStreamingLimit(MAX_UNCOMPRESSED, 'The expanded Chrome trace exceeded 512 MiB.'),
      new Writable({ write(_chunk, _encoding, done) { done(); } }), { signal });
  } catch (error) {
    if (error.code === 'LIMIT_EXCEEDED') throw error;
    if (signal?.aborted) {
      if (signal.reason?.name === 'TimeoutError' || signal.reason?.code === 'TIMEOUT') {
        throw failure('TIMEOUT', 'Chrome trace validation exceeded its deadline.');
      }
      throw failure('CANCELLED', 'Chrome trace validation was cancelled.');
    }
    throw failure('UNSAFE_ARTIFACT', 'The Chrome trace is not a valid gzip stream.');
  }
  if (checksum && checksum.digest('hex') !== expected.sha256) {
    throw failure('UNSAFE_ARTIFACT', 'The trace digest changed before import.');
  }
}

const fields = ['kind', 'id', 'ts', 'dur', 'name', 'pid', 'tid', 'track', 'start_count', 'end_count', 'self_count', 'inclusive_count'];
function buildQuery(marker) {
  const prefix = 'agentic-debugger-';
  const pattern = /^agentic-debugger-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}-start$/;
  const name = pattern.test(marker?.name) ? marker.name : `${prefix}absent-start`;
  const end = `${name.slice(0, -5)}end`;
  return `
WITH RECURSIVE
marker AS (
  SELECT s.id, s.ts, s.name, s.track_id, t.utid, t.tid, p.pid
  FROM slice s JOIN thread_track tr ON tr.id=s.track_id JOIN thread t ON t.utid=tr.utid
  JOIN process p ON p.upid=t.upid
  WHERE s.name IN ('${name}', '${end}') AND s.category='blink.user_timing' AND t.name='CrRendererMain'
  LIMIT 3
),
window AS (
  SELECT a.utid, a.tid, a.pid, a.ts AS first, b.ts AS last
  FROM marker a JOIN marker b ON a.utid=b.utid AND a.ts < b.ts
  WHERE a.name='${name}' AND b.name='${end}' AND (SELECT count(*) FROM marker)=2
),
task_rows AS (
  SELECT s.id,s.ts,s.dur,s.name,w.pid,w.tid,s.track_id
  FROM window w JOIN thread_track tr ON tr.utid=w.utid JOIN slice s ON s.track_id=tr.id
  WHERE s.name='RunTask' AND s.category='disabled-by-default-devtools.timeline' AND s.dur>=10000000
    AND s.ts<w.last AND s.ts+s.dur>w.first
  ORDER BY s.dur DESC,s.ts,s.id LIMIT 401
),
layout_rows AS (
  SELECT s.id,s.ts,s.dur,s.name,w.pid,w.tid,s.track_id
  FROM window w JOIN thread_track tr ON tr.utid=w.utid JOIN slice s ON s.track_id=tr.id
  WHERE s.name IN ('Layout','UpdateLayoutTree') AND s.category='devtools.timeline' AND s.dur>=0
    AND s.ts>=w.first AND s.ts<w.last
  ORDER BY s.dur DESC,s.ts,s.id LIMIT 401
),
sample_rows AS (
  SELECT s.id,s.callsite_id
  FROM window w JOIN cpu_profile_stack_sample s ON s.utid=w.utid
  WHERE s.ts>=w.first AND s.ts<w.last AND s.callsite_id IS NOT NULL
  ORDER BY s.ts,s.id LIMIT 6001
),
sample_paths(id,callsite_id,depth) AS (
  SELECT id, callsite_id, 0 FROM sample_rows
  UNION ALL
  SELECT p.id, c.parent_id, p.depth+1
  FROM sample_paths p JOIN stack_profile_callsite c ON p.callsite_id=c.id
  WHERE c.parent_id IS NOT NULL AND p.depth<63
),
function_groups AS (
  SELECT f.id,f.name,SUM(CASE WHEN p.depth=0 THEN 1 ELSE 0 END) AS self_count,COUNT(DISTINCT p.id) AS inclusive_count
  FROM sample_paths p JOIN stack_profile_callsite c ON p.callsite_id=c.id
  JOIN stack_profile_frame f ON c.frame_id=f.id
  WHERE f.name NOT IN ('','(program)','(idle)','(garbage collector)','(root)')
  GROUP BY f.id,f.name ORDER BY self_count DESC,inclusive_count DESC,f.id LIMIT 65
)
SELECT * FROM (
  SELECT 'meta' AS kind,0 AS id,0 AS ts,0 AS dur,'' AS name,0 AS pid,0 AS tid,0 AS track,
    (SELECT count(*) FROM slice) AS start_count,(SELECT count(*) FROM thread_track) AS end_count,
    (SELECT count(*) FROM sample_rows) AS self_count,0 AS inclusive_count
  UNION ALL SELECT 'marker',id,ts,0,name,pid,tid,track_id,0,0,0,0 FROM marker
  UNION ALL SELECT 'task',id,ts,dur,name,pid,tid,track_id,0,0,0,0 FROM task_rows
  UNION ALL SELECT 'layout',id,ts,dur,name,pid,tid,track_id,0,0,0,0 FROM layout_rows
  UNION ALL SELECT 'cpu',g.id,w.first,w.last-w.first,substr(g.name,1,120),w.pid,w.tid,0,0,0,g.self_count,g.inclusive_count
    FROM function_groups g CROSS JOIN window w
)
ORDER BY kind,ts,id`;
}

const markerRow = (rows, markerName) => rows.filter(row => row.kind === 'marker' && row.name === markerName);
function clockMapping(rows, marker, browserClocks) {
  const document = browserClocks.find(clock => clock.clockId === marker?.clockId);
  const [start] = markerRow(rows, marker?.name);
  const [end] = markerRow(rows, marker?.endName);
  if (!document || !start || !end || markerRow(rows, marker.name).length !== 1 || markerRow(rows, marker.endName).length !== 1 ||
      start.pid !== end.pid || start.tid !== end.tid || !Number.isFinite(marker.captureStartNative) || !Number.isFinite(marker.captureEndNative) ||
      !Number.isFinite(document.captureStartNative)) return undefined;
  const total = Number(BigInt(end.ts) - BigInt(start.ts)) / 1e6;
  const elapsed = marker.captureEndNative - marker.captureStartNative;
  const drift = Math.abs(total - elapsed);
  // Two same-thread User Timing anchors must agree within timestamp granularity and scheduling noise.
  if (!(total > 0) || drift > 2) return undefined;
  return { start, end, total, document: { ...document, status: 'verified' }, trace: {
    clockId: 'perfetto-trace', nativeUnit: 'ns', captureStartNative: start.ts,
    status: 'verified', method: 'two-same-renderer-thread-user-timing-marks', referenceClockId: document.clockId,
    offsetMs: marker.captureStartNative - document.captureStartNative, uncertaintyMs: Math.max(0.2, drift),
  } };
}

function toObservations(rows, runId, mapping, marker) {
  if (!mapping) return [];
  const sourceIds = { task: 'chrome-trace', layout: 'perfetto-layout', cpu: 'perfetto-cpu' };
  const context = { clockId: mapping.trace.clockId, documentId: marker.documentId, targetId: marker.targetId,
    threadId: `renderer-${mapping.start.pid}-${mapping.start.tid}` };
  const limits = { task: 400, layout: 400, cpu: 64 };
  const counts = { task: 0, layout: 0, cpu: 0 };
  const observations = [];
  const start = BigInt(mapping.start.ts);
  const sampleCount = Number(rows.find(row => row.kind === 'meta').self_count);
  for (const row of rows) {
    const sourceId = sourceIds[row.kind];
    if (!sourceId || counts[row.kind]++ >= limits[row.kind]) continue;
    const timestamp = BigInt(row.ts);
    const duration = Number(row.dur) / 1e6;
    const startMs = Number(timestamp - start) / 1e6;
    const data = { pid: Number(row.pid), tid: Number(row.tid), trackId: Number(row.track),
      nativeStartNs: row.ts, nativeDurationNs: row.dur };
    const metrics = {};
    let label;
    if (row.kind === 'cpu') {
      const self = Number(row.self_count);
      metrics.selfSamples = measured(self, 'count', 'perfetto-leaf-stack-sample-count', sampleCount);
      metrics.inclusiveSamples = measured(Number(row.inclusive_count), 'count', 'perfetto-distinct-samples-containing-frame', sampleCount);
      if (sampleCount < 6001 && sampleCount > 0) {
        metrics.sampleShare = measured(self / sampleCount, 'ratio', 'self-samples-over-all-captured-thread-samples', sampleCount);
      }
      if (/^[A-Za-z_$][\w$.-]{0,62}$/.test(row.name) && !/secret|token|password|credential|cookie|auth|api[-_]?key/i.test(row.name)) label = row.name;
    } else {
      metrics.duration = measured(duration, 'ms', row.kind === 'task' ? 'perfetto-chrome-renderer-main-RunTask' : 'perfetto-chrome-renderer-layout-slice');
      data.mainThread = true;
      label = row.name;
    }
    observations.push({ id: observationId(runId, sourceId, row.id), sourceId,
      kind: row.kind === 'cpu' ? 'cpu-sample-group' : row.kind, context, startMs, endMs: startMs + duration,
      data, metrics, sourceRefs: [{ artifactId: normalizedArtifactId(runId), locator: `row:${row.id}` }],
      ...(label ? { label } : {}) });
  }
  return observations;
}

function sourceCoverage(sourceId, observations, rows, mapping, marker) {
  const reasons = [];
  let status = 'complete';
  const kind = { 'chrome-trace': 'task', 'perfetto-layout': 'layout', 'perfetto-cpu': 'cpu' }[sourceId];
  const observedCount = observations.filter(item => item.sourceId === sourceId).length;
  const truncated = rows.filter(row => row.kind === kind).length > observedCount ||
    (kind === 'cpu' && Number(rows.find(row => row.kind === 'meta').self_count) >= 6001);
  if (!mapping) { status = 'unavailable'; reasons.push('Two trace markers could not confirm document and renderer clock alignment.'); }
  else if (kind === 'cpu' && !observedCount) { status = 'unavailable'; reasons.push('No attributed CPU stack samples were imported in the capture window.'); }
  else if (truncated) {
    status = 'partial'; reasons.push('The Perfetto dataset exceeded the bounded query rows or sample cap.');
  }
  return { sourceId, adapterVersion: `perfetto-${PERFETTO_VERSION}-sql-${SQL_VERSION}`, status,
    scope: mapping ? { documentId: marker.documentId, targetId: marker.targetId,
      threadId: `renderer-${mapping.start.pid}-${mapping.start.tid}` } : {},
    ...(mapping ? { interval: { startMs: 0, endMs: mapping.total, clockId: mapping.trace.clockId } } : {}),
    limits: kind === 'cpu' ? { maxRows: 64, maxSamples: 6000, maxStackDepth: 64 } : { maxRows: 400 },
    observedCount, ...(!truncated ? { droppedCount: 0 } : {}), reasons };
}

export async function analyzeTrace(config, { tracePath, runId, signal, clocks = [], clockMarkers = [], traceProfile, expectedArtifact, diagnostics, nativeQueryMs }) {
  async function phase(name, task) {
    const started = performance.now();
    try { return await task(); }
    catch (error) { if (diagnostics) diagnostics.failedPhase = name; throw error; }
    finally { if (diagnostics) diagnostics.phaseMs[name] = performance.now() - started; }
  }
  const deadlines = diagnostics ? { validationMs: 12000, resolveMs: 35000, nativeQueryMs: nativeQueryMs ?? 18000 }
    : { nativeQueryMs: nativeQueryMs ?? 5000 };
  if (diagnostics) diagnostics.deadlines = deadlines;
  const validationDeadline = diagnostics && AbortSignal.timeout(deadlines.validationMs);
  const validationSignal = validationDeadline ? (signal ? AbortSignal.any([signal, validationDeadline]) : validationDeadline) : signal;
  await phase('validateGzip', () => validateTrace(tracePath, validationSignal, expectedArtifact));
  const resolveDeadline = diagnostics && AbortSignal.timeout(deadlines.resolveMs);
  const resolveSignal = resolveDeadline && signal ? AbortSignal.any([signal, resolveDeadline]) : resolveDeadline || signal;
  const native = await phase('resolveBinary', () => resolveNative(config, { signal: resolveSignal, download: true }));
  const marker = clockMarkers.length === 1 ? clockMarkers[0] : undefined;
  const started = performance.now();
  const { stdout } = await phase('nativeImportAndQuery', () => nativeExec(native.path,
    ['query', '--quiet', '--format', 'csv', '--max-rows', '1000', '--max-bytes', '500000', tracePath, buildQuery(marker)],
    { signal, timeout: deadlines.nativeQueryMs, diagnostics }));
  const rows = await phase('parseRows', () => {
    try {
      const parsed = parse(stdout, { columns: headers => {
        if (headers.join(',') !== fields.join(',')) throw new Error('schema drift');
        return headers;
      }, skip_empty_lines: true, max_record_size: 2048 });
      if (!parsed.length || parsed.length > 1000 || parsed.filter(row => row.kind === 'meta').length !== 1 ||
          parsed.some(row => ['id', 'ts', 'dur', 'pid', 'tid', 'track', 'start_count', 'end_count', 'self_count', 'inclusive_count']
            .some(field => !/^\d{1,20}$/.test(row[field])) || !['meta', 'marker', 'task', 'layout', 'cpu'].includes(row.kind))) throw new Error('schema drift');
      if (Number(parsed.find(row => row.kind === 'meta').start_count) < 1) throw new Error('empty import');
      return parsed;
    } catch { throw failure('TRACE_IMPORT_FAILED', 'Perfetto did not return valid rows for the pinned query template.'); }
  });
  const meta = rows.find(row => row.kind === 'meta');
  const mapping = clockMapping(rows, marker, clocks);
  const sourceIds = ['chrome-trace', 'perfetto-layout', 'perfetto-cpu'];
  const adaptive = isDirectTrace(traceProfile) && traceProfile !== directTraceProfile;
  const policy = adaptive ? traceProfiles[traceProfile] : undefined;
  const excluded = policy ? sourceIds.filter((_, index) => !policy.categories.includes([
    'disabled-by-default-devtools.timeline', 'devtools.timeline', 'disabled-by-default-v8.cpu_profiler',
  ][index])) : [];
  const observations = toObservations(rows, runId, mapping, marker).filter(item => !excluded.includes(item.sourceId));
  const coverage = sourceIds.map(sourceId => {
    if (excluded.includes(sourceId)) return { sourceId, adapterVersion: `perfetto-${PERFETTO_VERSION}-sql-${SQL_VERSION}`,
      scope: {}, status: 'not-applicable', observedCount: 0, reasons: ['The selected trace profile omits the required category.'] };
    const source = sourceCoverage(sourceId, observations, rows, mapping, marker);
    if (adaptive && source.status === 'complete' && !source.observedCount) {
      const { droppedCount: _droppedCount, ...unknown } = source;
      return { ...unknown, status: 'unavailable', reasons: ['No scoped events demonstrated runtime coverage for this source.'] };
    }
    return source;
  });
  if (traceProfile === 'trace-gc-v1') coverage.push({
    sourceId: 'raw-gc-trace', adapterVersion: `perfetto-${PERFETTO_VERSION}-sql-${SQL_VERSION}`,
    scope: {}, status: 'unavailable', observedCount: 0,
    reasons: ['The raw diagnostic trace requests GC categories. Scoped GC event coverage has not been verified.'],
  });
  return {
    version: native.version, observations, coverage,
    clocks: mapping ? [mapping.document, mapping.trace] : [],
    limitations: ['Chrome trace-derived layout slices do not establish forced layout.',
      'Perfetto CPU samples characterize only the selected renderer window and do not measure exact wall time.',
      ...(mapping ? [] : ['Trace import succeeded without a verified mapping to the selected document.'])],
    importSummary: { wallMs: performance.now() - started, sliceCount: Number(meta.start_count), threadTrackCount: Number(meta.end_count),
      sampleCount: Number(meta.self_count) < 6001 ? Number(meta.self_count) : null, sqlVersion: SQL_VERSION, provenance: native.provenance },
  };
}
