import { AsyncLocalStorage } from 'node:async_hooks';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, realpath, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { errorEnvelope } from './errors.mjs';
import { captureModes } from './trace-capture.mjs';

const segmentLimit = 4 * 1024 * 1024;
const queueLimit = 1024;
const kinds = ['request', 'job', 'phase', 'upstream', 'lifecycle'];
const outcomes = ['ok', 'accepted', 'failed', 'cancelled'];
const safeNames = new Set([
  'debug_capabilities', 'debug_connect', 'debug_page', 'debug_record', 'debug_replay', 'debug_diagnose',
  'debug_app', 'debug_import_attestation', 'debug_inspect', 'debug_query', 'debug_plan', 'debug_criteria', 'debug_compare', 'debug_verify', 'debug_status', 'debug_cancel',
  'debug_research', 'debug_campaign',
  'debug_memory', 'HeapProfiler.enable', 'HeapProfiler.disable', 'HeapProfiler.collectGarbage', 'HeapProfiler.takeHeapSnapshot',
  'HeapProfiler.startSampling', 'HeapProfiler.stopSampling', 'Runtime.getHeapUsage', 'Memory.getDOMCounters',
  'get_heapsnapshot_details', 'get_heapsnapshot_class_nodes', 'compare_heapsnapshots', 'close_heapsnapshot',
  'get_heapsnapshot_retaining_paths', 'get_heapsnapshot_retainers', 'get_heapsnapshot_dominators', 'get_heapsnapshot_object_details',
  'debug_export', 'debug_close', 'tools/list', 'resources/list', 'resources/read', 'resources/templates/list',
  'queued', 'connect', 'prepare', 'preflight', 'capture', 'actions', 'finalize', 'import', 'normalize', 'analyze',
  'compare', 'verify', 'export', 'cleanup', 'unknown',
  'stdio.start', 'initialize', 'list_pages', 'performance_start_trace', 'performance_stop_trace', 'trace.query',
  'trace.capture', 'trace.prepare', 'trace.start', 'trace.finalize', 'trace.streamDrainAndGzip', 'trace.closeStream',
  'trace.validate', 'trace.commit',
  'Target.getTargetInfo', 'Runtime.enable', 'Network.enable', 'Performance.enable', 'Performance.getMetrics', 'Runtime.getIsolateId',
  'Page.enable', 'Page.getFrameTree', 'Page.createIsolatedWorld', 'Runtime.addBinding', 'Runtime.evaluate',
  'Page.addScriptToEvaluateOnNewDocument', 'Page.removeScriptToEvaluateOnNewDocument',
  'WebMCP.invokeTool', 'Profiler.enable', 'Profiler.setSamplingInterval', 'Profiler.start', 'Profiler.stop', 'Profiler.disable',
  'Debugger.enable', 'Debugger.disable',
]);
const allowedRef = /^(?:(?:job|session|run|attempt|research|campaign|experiment)-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}|(?:scenario|report|comparison|verification|artifact|criteria|research|campaign|attempt|event)-[a-f0-9]{64})$/;

function refFields(data = {}) {
  const values = {};
  for (const key of ['sessionId', 'jobId', 'runId', 'researchId', 'campaignId', 'attemptId',
    'scenarioId', 'criteriaId', 'experimentId', 'comparisonId', 'reportId', 'verificationId', 'refId', 'artifactId', 'eventId']) {
    if (typeof data[key] === 'string' && allowedRef.test(data[key])) values[key] = data[key];
  }
  for (const key of ['runIds', 'artifactIds']) {
    if (Array.isArray(data[key])) values[key] = data[key].slice(0, 32).filter(item => typeof item === 'string' && allowedRef.test(item));
  }
  return values;
}

function sanitizeBackend(backend) {
  return ['devtools-mcp', 'cdp', 'perfetto'].includes(backend) ? backend : undefined;
}

function shapeSize(value) {
  return value === undefined ? undefined : Buffer.byteLength(JSON.stringify(value), 'utf8');
}

async function safeFile(path, { write = false, bound = segmentLimit } = {}) {
  let before;
  try { before = await lstat(path); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    if (!write) return undefined;
  }
  if (before && (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || before.size > bound)) {
    throw new Error('Invalid audit segment');
  }
  const access = write
    ? constants.O_RDWR | constants.O_APPEND | (before ? 0 : constants.O_CREAT | constants.O_EXCL)
    : constants.O_RDONLY;
  const handle = await open(path, access | (constants.O_NOFOLLOW ?? 0), 0o600);
  try {
    const current = await handle.stat();
    if (!current.isFile() || current.nlink !== 1 || current.size > bound ||
        (before && (before.ino !== current.ino || before.dev !== current.dev))) throw new Error('Invalid audit segment');
    return { handle, size: current.size };
  } catch (error) {
    await handle.close();
    throw error;
  }
}

async function readSegment(path, bound) {
  const file = await safeFile(path, { bound });
  if (!file) return '';
  try {
    const bytes = Buffer.alloc(file.size);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.handle.read(bytes, offset, bytes.length - offset, offset);
      if (bytesRead === 0) throw new Error('Incomplete audit read');
      offset += bytesRead;
    }
    return bytes.toString('utf8');
  } finally { await file.handle.close(); }
}

function counter() {
  return { started: 0, finished: 0, failed: 0, cancelled: 0, accepted: 0, idempotentReplays: 0, inputBytes: 0, outputBytes: 0, elapsedMsSum: 0 };
}

export function summarizeAudit(segments, currentProcess) {
  const byOperation = {};
  const errors = {};
  const pending = new Map();
  let malformed = 0;
  let unmatchedFinishes = 0;
  for (const segment of segments) {
    for (const line of segment.split('\n')) {
      if (!line) continue;
      try {
        const event = JSON.parse(line);
        const { schemaVersion, kind, name, id, type, outcome } = event;
        if (schemaVersion !== 1 || !kinds.includes(kind) || !safeNames.has(name) ||
            typeof id !== 'string' || !['start', 'finish'].includes(type) ||
            (type === 'finish' && !outcomes.includes(outcome))) throw new Error('Invalid audit event');
        const key = kind + ':' + name;
        const row = byOperation[key] ??= counter();
        if (type === 'start') {
          row.started += 1;
          row.inputBytes += Number.isSafeInteger(event.inputBytes) && event.inputBytes >= 0 ? event.inputBytes : 0;
          pending.set(id, event.processId);
        } else {
          row.finished += 1;
          row.failed += Number(outcome === 'failed');
          row.cancelled += Number(outcome === 'cancelled');
          row.accepted += Number(outcome === 'accepted');
          row.idempotentReplays += Number(event.idempotentReplay === true);
          row.elapsedMsSum += Number.isFinite(event.elapsedMs) && event.elapsedMs >= 0 ? event.elapsedMs : 0;
          row.outputBytes += Number.isSafeInteger(event.outputBytes) && event.outputBytes >= 0 ? event.outputBytes : 0;
          if (!pending.delete(id)) unmatchedFinishes += 1;
          if (outcome === 'failed' || outcome === 'cancelled') {
            const code = errorEnvelope({ code: event.code }).code;
            errors[code] = (errors[code] ?? 0) + 1;
          }
        }
      } catch {
        malformed += 1;
      }
    }
  }
  const active = [...pending.values()].filter(processId => processId === currentProcess).length;
  return { schemaVersion: 1, byOperation, errors, incomplete: { active, prior: pending.size - active, unmatchedFinishes, malformed } };
}

export class AuditLog {
  #processId = randomUUID();
  #secret = randomBytes(32);
  #context = new AsyncLocalStorage();
  #writer;
  #tail = Promise.resolve();
  #queued = 0;
  #dropped = 0;
  #closed = false;
  #failed = false;
  #paths;

  static async open(dir, { readOnly = false, maxSegmentBytes = segmentLimit } = {}) {
    return new AuditLog(await realpath(dir), readOnly, maxSegmentBytes);
  }

  constructor(root, readOnly, maxSegmentBytes) {
    this.#paths = [join(root, 'audit.previous.ndjson'), join(root, 'audit.current.ndjson')];
    this.readOnly = readOnly;
    this.maxSegmentBytes = maxSegmentBytes;
  }

  #tag(value) {
    if (typeof value !== 'string' || value.length > 256) return undefined;
    return createHmac('sha256', this.#secret).update(value).digest('hex');
  }

  /**
   * @param {string} kind
   * @param {string} name
   * @param {{ inputBytes?: number, args?: object, host?: object, backend?: string, retry?: boolean }} [options]
   */
  begin(kind, name, options = {}) {
    const { inputBytes, args, host, backend, retry = false } = options;
    if (this.readOnly || this.#closed) return undefined;
    const parent = this.#context.getStore();
    const span = {
      schemaVersion: 1, processId: this.#processId, kind, name: safeNames.has(name) ? name : 'unknown',
      id: randomUUID(), parentId: parent?.id, rootId: parent?.rootId ?? parent?.id,
      refs: { ...parent?.refs, ...refFields(args) }, backend: sanitizeBackend(backend),
        capture: captureModes.includes(args?.capture) ? args.capture : parent?.capture,
      requestTag: this.#tag(args?.requestId) ?? parent?.requestTag,
      hostTag: this.#tag(host?.name) ?? parent?.hostTag,
      hostVersion: typeof host?.version === 'string' && /^\d{1,8}(?:\.\d{1,8}){1,3}$/.test(host.version) ? host.version : parent?.hostVersion,
      retry: Boolean(retry),
      idempotentReplay: false,
      polling: name === 'debug_status',
    };
    const startNs = process.hrtime.bigint();
    this.#record({ ...span, type: 'start', wallTime: new Date().toISOString(), monotonicNs: startNs.toString(), inputBytes });
    return { ...span, startNs };
  }

  /**
   * @param {ReturnType<AuditLog['begin']>} span
   * @param {{ outcome?: string, outputBytes?: number, code?: string, refs?: object }} [options]
   */
  finish(span, options = {}) {
    const { outcome = 'ok', outputBytes, code, refs } = options;
    if (!span) return;
    const { startNs, ...metadata } = span;
    const endNs = process.hrtime.bigint();
    this.#record({
      ...metadata, refs: { ...metadata.refs, ...refFields(refs) }, type: 'finish',
      wallTime: new Date().toISOString(), monotonicNs: endNs.toString(),
      elapsedMs: Number(endNs - startNs) / 1e6, outcome, outputBytes,
      code: code === undefined ? undefined : errorEnvelope({ code }).code,
    });
  }

  noteIdempotentReplay() {
    const span = this.#context.getStore();
    if (span?.kind === 'request') span.idempotentReplay = true;
  }

  within(span, fn) {
    return span ? this.#context.run(span, fn) : fn();
  }

  async measureUpstream(backend, name, args, fn, refs, validate) {
    const span = this.begin('upstream', name, { backend, inputBytes: shapeSize(args), args: refs });
    let outputBytes;
    try {
      const value = await this.within(span, fn);
      outputBytes = args === undefined ? undefined : shapeSize(value);
      validate?.(value);
      this.finish(span, { outputBytes });
      return value;
    } catch (error) {
      const { code } = errorEnvelope(error);
      this.finish(span, { code, outcome: code === 'CANCELLED' ? 'cancelled' : 'failed', outputBytes });
      throw error;
    }
  }

  #record(event) {
    if (this.#closed || this.#failed || this.#queued >= queueLimit) {
      this.#dropped += 1;
      return;
    }
    const line = Buffer.from(JSON.stringify(event) + '\n');
    this.#queued += 1;
    this.#tail = this.#tail.then(async () => {
      if (this.#failed) {
        this.#dropped += 1;
        return;
      }
      try { await this.#append(line); }
      catch {
        this.#failed = true;
        this.#dropped += 1;
      }
    }).finally(() => { this.#queued -= 1; });
  }

  async #append(line) {
    const [previous, current] = this.#paths;
    if (!this.#writer) {
      this.#writer = await safeFile(current, { write: true, bound: this.maxSegmentBytes });
      const { handle, size } = this.#writer;
      if (size > 0 && size < this.maxSegmentBytes) {
        const last = Buffer.alloc(1);
        await handle.read(last, 0, 1, size - 1);
        if (last[0] !== 10) {
          await handle.write('\n');
          this.#writer.size += 1;
        }
      }
    }
    if (line.length > this.maxSegmentBytes) {
      this.#dropped += 1;
      return;
    }
    if (this.#writer.size + line.length > this.maxSegmentBytes) {
      await this.#writer.handle.sync();
      await this.#writer.handle.close();
      this.#writer = undefined;
      const existing = await safeFile(previous, { bound: this.maxSegmentBytes });
      await existing?.handle.close();
      await rename(current, previous);
      this.#writer = await safeFile(current, { write: true, bound: this.maxSegmentBytes });
    }
    const { bytesWritten } = await this.#writer.handle.write(line);
    if (bytesWritten !== line.length) throw new Error('Short audit write');
    this.#writer.size += bytesWritten;
  }

  async summary() {
    // Share an in-flight snapshot among MCP clients rather than queueing multiple disk scans.
    this.pendingSummary ??= this.#tail.then(async () => {
      try {
        const segments = await Promise.all(this.#paths.map(path => readSegment(path, this.maxSegmentBytes)));
        return { ...summarizeAudit(segments, this.#processId), status: this.#failed || this.#dropped ? 'partial' : segments.some(Boolean) ? 'available' : 'unavailable',
          coverage: 'retained segments only', droppedThisProcess: this.#dropped };
      } catch {
        return { schemaVersion: 1, status: 'unavailable', reason: 'Audit segment could not be verified' };
      }
    }).finally(() => { this.pendingSummary = undefined; });
    this.#tail = this.pendingSummary.then(() => {});
    return this.pendingSummary;
  }

  async close() {
    this.#closed = true;
    await this.#tail;
    if (this.#writer) {
      try { await this.#writer.handle.sync(); }
      finally { await this.#writer.handle.close(); }
    }
  }
}
