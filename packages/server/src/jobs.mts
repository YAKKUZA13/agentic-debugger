import { buildIdSchema } from './evidence/build-identity.mjs';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { z } from 'zod';
import type { AuditLog } from './audit.mjs';
import { allocationFailureSchema } from './memory-contract.mjs';
import { appResultSchema } from './application-diagnostics.mjs';
import { DebuggerError, errorEnvelope } from './errors.mjs';

import { errorSchema } from './evidence/measurement-contract.mjs';

export { errorSchema };

const terminal = new Set(['succeeded', 'failed', 'cancelled', 'interrupted']);
const clock = () => performance.now();
const limit = 256;
const jobIdSchema = z.string().regex(/^job-[a-f0-9-]{36}$/);
const runIdSchema = z.string().regex(/^run-[a-f0-9-]{36}$/);
const hashId = (prefix: string) => z.string().regex(new RegExp(`^${prefix}-[a-f0-9]{64}$`));
const statusSchema = z.enum(['complete', 'partial']);
export const jobResultSchema = z.strictObject({
  application: appResultSchema.optional(), attestationId: hashId('attestation').optional(),
  runIds: z.array(runIdSchema).max(20).optional(),
  reportId: hashId('report').optional(), scenarioId: hashId('scenario').optional(),
  criteriaId: hashId('criteria').optional(), criteriaHash: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  researchId: hashId('research').optional(), campaignId: hashId('campaign').optional(),
  checkpointRevision: z.int().min(1).max(1024).optional(), nextArm: z.enum(['baseline', 'current']).optional(),
  campaignStatus: z.enum(['planned', 'ready', 'recorded', 'complete', 'paused', 'interrupted']).optional(),
  experimentId: z.string().regex(/^experiment-[a-f0-9-]{36}$/).optional(),
  comparisonId: hashId('comparison').optional(), verificationId: hashId('verification').optional(),
  artifactId: hashId('artifact').optional(), artifactIds: z.array(hashId('artifact')).max(32).optional(),
  sessionId: z.string().regex(/^session-[a-f0-9-]{36}$/).optional(),
  buildId: buildIdSchema.optional(),
  targetOrigin: z.string().max(2048).optional(), summary: z.string().max(256).optional(),
  allocationFailure: allocationFailureSchema.optional(),
  captureBoundary: z.enum(['capture-raw-bytes', 'capture-chunk-bytes', 'capture-store-space']).optional(),
  analysisEligibility: z.array(z.strictObject({ stage: z.enum(['S0', 'S1', 'S2']),
    analysisEligibility: z.record(z.string().max(48), z.strictObject({
      status: z.enum(['candidate', 'analysis-unavailable']), operations: z.array(z.string().max(16)).max(8),
      reason: z.string().max(32).optional(), rawLimit: z.int().nonnegative(),
    })) })).max(3).optional(),
  status: statusSchema.optional(), verdict: z.enum(['pass', 'fail', 'inconclusive']).optional(),
  comparability: z.string().max(64).optional(), includeRaw: z.boolean().optional(), runCount: z.int().min(0).max(20).optional(),
});
export const jobStatusSchema = z.strictObject({
  jobId: jobIdSchema, state: z.enum(['queued', 'running', 'cancelling', 'succeeded', 'failed', 'cancelled', 'interrupted']),
  terminal: z.boolean(), elapsedMs: z.number().nonnegative(),
  phase: z.enum(['connect', 'prepare', 'preflight', 'capture', 'actions', 'finalize', 'import', 'normalize', 'analyze', 'compare', 'verify', 'export', 'cleanup']).optional(),
  result: jobResultSchema.optional(), error: errorSchema.optional(),
});
export const acceptedSchema = z.strictObject({ accepted: z.literal(true), jobId: jobIdSchema });

type JobStatus = z.infer<typeof jobStatusSchema>;
type JobPhase = NonNullable<JobStatus['phase']>;
type JobInput = { requestId?: string; sessionId?: string; [key: string]: unknown };
type RunJob = (signal: AbortSignal, phase: (value: JobPhase) => void) => Promise<unknown>;
interface Job {
  id: string;
  state: JobStatus['state'];
  phase?: JobPhase;
  result?: JobStatus['result'];
  error?: JobStatus['error'];
  elapsedMs?: number;
  start?: number;
  controller?: AbortController;
  sessionId?: string;
  done?: Promise<void>;
}
interface LiveJob extends Job {
  controller: AbortController;
}

function canonical(input: unknown): unknown {
  if (Array.isArray(input)) return input.map(canonical);
  if (input === null || typeof input !== 'object') return input;
  const record = input as Record<string, unknown>;
  return Object.fromEntries(Object.keys(record).sort().map(key => [key, canonical(record[key])]));
}

export class JobManager {
  readonly root: string;
  readonly readOnly: boolean;
  readonly audit?: AuditLog;
  readonly entries = new Map<string, Job>();
  readonly requests = new Map<string, { id: string; fingerprint: string; ready: Promise<void> }>();
  readonly journal: string;
  active?: LiveJob;
  cleanup?: LiveJob;
  closed = false;
  pendingWrite: Promise<void> = Promise.resolve();

  static async open(dir: string, { readOnly = false, audit }: { readOnly?: boolean; audit?: AuditLog } = {}): Promise<JobManager> {
    const root = await realpath(dir);
    const manager = new JobManager(root, readOnly, audit);
    const prior = await manager.readJournal();
    for (const previous of prior) {
      const { jobId, state, elapsedMs, result, error, phase } = previous;
      const status = terminal.has(state) ? { state, result, error: error && errorEnvelope(error), phase } : { state: 'interrupted' as const };
      manager.entries.set(jobId, { id: jobId, ...status, elapsedMs });
    }
    if (prior.some(entry => !terminal.has(entry.state))) await manager.persist();
    return manager;
  }

  constructor(root: string, readOnly: boolean, audit?: AuditLog) {
    this.root = root;
    this.readOnly = readOnly;
    this.audit = audit;
    this.journal = join(root, 'jobs.json');
  }

  async readJournal(): Promise<JobStatus[]> {
    try {
      const info = await lstat(this.journal);
      if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || info.size > 2_000_000) throw new DebuggerError('UNSAFE_ARTIFACT');
      const file = await open(this.journal, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      try {
        const current = await file.stat();
        if (info.ino !== current.ino || info.dev !== current.dev || current.nlink !== 1 || info.size !== current.size) throw new DebuggerError('UNSAFE_ARTIFACT');
        const bytes = Buffer.alloc(info.size + 1);
        const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
        if (bytesRead !== info.size) throw new DebuggerError('UNSAFE_ARTIFACT');
        const stored = z.array(jobStatusSchema).max(limit).parse(JSON.parse(bytes.subarray(0, bytesRead).toString('utf8')));
        return stored.map(item => {
          if (!item.result) return item;
          const { targetOrigin: _origin, summary: _summary, ...result } = item.result;
          return { ...item, result };
        });
      } finally { await file.close(); }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw new DebuggerError('UNSAFE_ARTIFACT');
    }
  }

  status(jobId: string): JobStatus {
    const job = this.entries.get(jobId);
    if (!job) throw new DebuggerError('INVALID_ARGUMENT');
    return {
      jobId,
      state: job.state,
      terminal: terminal.has(job.state),
      elapsedMs: job.elapsedMs ?? Math.max(0, clock() - (job.start ?? clock())),
      ...(job.phase && { phase: job.phase }),
      ...(job.result && { result: job.result }),
      ...(job.error && { error: job.error }),
    };
  }

  persist() {
    if (this.readOnly) return Promise.resolve();
    const bytes = JSON.stringify([...this.entries.keys()].map(id => {
      const entry = this.status(id);
      if (!entry.result) return entry;
      const { targetOrigin: _origin, summary: _summary, ...result } = entry.result;
      return { ...entry, result };
    }));
    const next = this.pendingWrite.catch(() => {}).then(async () => {
      const tmp = join(this.root, `jobs-${randomUUID()}.tmp`);
      try {
        await writeFile(tmp, bytes, { flag: 'wx', mode: 0o600 });
        await rename(tmp, this.journal);
      } finally {
        await rm(tmp, { force: true }).catch(() => {});
      }
    });
    this.pendingWrite = next;
    return next;
  }

  forgetOldJobs() {
    while (this.entries.size >= limit) {
      const oldest = [...this.entries.values()].find(job => terminal.has(job.state))?.id;
      if (!oldest) throw new DebuggerError('BUSY');
      this.entries.delete(oldest);
      for (const [key, request] of this.requests) {
        if (request.id === oldest) this.requests.delete(key);
      }
    }
  }

  async submit(tool: string, args: JobInput, execute: RunJob, { timeoutMs = 120_000, allowDuringWork = false } = {}): Promise<z.infer<typeof acceptedSchema>> {
    if (this.closed) throw new DebuggerError('CANCELLED');
    const { requestId, ...payload } = args;
    const key = requestId === undefined ? undefined : JSON.stringify([args.sessionId ?? 'instance', requestId]);
    const fingerprint = key === undefined ? undefined : JSON.stringify([tool, canonical(payload)]);
    const previous = key === undefined ? undefined : this.requests.get(key);
    if (previous) {
      if (previous.fingerprint !== fingerprint) throw new DebuggerError('CONFLICT');
      await previous.ready;
      this.audit?.noteIdempotentReplay();
      return { accepted: true, jobId: previous.id };
    }
    if (allowDuringWork ? this.cleanup : this.active || this.cleanup) throw new DebuggerError('BUSY');

    this.forgetOldJobs();
    const id = `job-${randomUUID()}`;
    const controller = new AbortController();
    const job: LiveJob = { id, controller, sessionId: args.sessionId, state: 'queued', start: clock() };
    this.entries.set(id, job);
    if (allowDuringWork) this.cleanup = job;
    else this.active = job;
    const ready = this.persist();
    if (key !== undefined && fingerprint !== undefined) this.requests.set(key, { id, fingerprint, ready });
    const audit = this.audit;
    if (audit) {
      const span = audit.begin('job', tool, { args: { ...args, jobId: id } });
      job.done = audit.within(span, async () => {
        await this.run(job, ready, execute, timeoutMs);
        audit.finish(span, {
          outcome: job.state === 'cancelled' ? 'cancelled' : job.state === 'failed' ? 'failed' : 'ok',
          code: job.error?.code, refs: job.result,
        });
      });
    } else {
      job.done = this.run(job, ready, execute, timeoutMs);
    }
    try { await ready; }
    catch (error) {
      if (key !== undefined) this.requests.delete(key);
      throw error;
    }
    return { accepted: true, jobId: id };
  }

  async run(job: LiveJob, ready: Promise<void>, execute: RunJob, timeoutMs: number): Promise<void> {
    const { controller } = job;
    let timer: NodeJS.Timeout | undefined;
    let activePhase = this.audit?.begin('phase', 'queued');
    try {
      await ready;
      await setImmediate();
      controller.signal.throwIfAborted();
      job.state = 'running';
      timer = setTimeout(() => controller.abort(new DebuggerError('TIMEOUT')), timeoutMs);
      timer.unref();
      const result = await execute(controller.signal, phase => {
        this.audit?.finish(activePhase);
        activePhase = this.audit?.begin('phase', phase);
        job.phase = phase;
      });
      if (result !== undefined) job.result = jobResultSchema.parse(result);
      controller.signal.throwIfAborted();
      job.state = 'succeeded';
    } catch (error) {
      const partial = jobResultSchema.safeParse(error && typeof error === 'object' && 'result' in error ? error.result : undefined);
      if (partial.success) job.result = partial.data;
      job.error = errorEnvelope(controller.signal.aborted ? controller.signal.reason : error);
      job.state = job.error.code === 'CANCELLED' ? 'cancelled' : 'failed';
    } finally {
      clearTimeout(timer);
      this.audit?.finish(activePhase, {
        outcome: job.state === 'cancelled' ? 'cancelled' : job.state === 'failed' ? 'failed' : 'ok',
        code: job.error?.code,
      });
      job.elapsedMs = Math.max(0, clock() - (job.start ?? clock()));
      if (this.active === job) this.active = undefined;
      if (this.cleanup === job) this.cleanup = undefined;
      await this.persist().catch(() => {});
    }
  }

  cancel(jobId: string): JobStatus {
    const job = this.entries.get(jobId);
    if (!job) throw new DebuggerError('INVALID_ARGUMENT');
    if (!terminal.has(job.state)) {
      job.state = 'cancelling';
      job.controller?.abort(new DebuggerError('CANCELLED'));
    }
    return this.status(jobId);
  }

  async cancelSession(sessionId: string): Promise<void> {
    const owner = this.active;
    if (!owner || owner.sessionId !== sessionId) return;
    this.cancel(owner.id);
    await owner.done;
  }

  async shutdown() {
    this.closed = true;
    const liveJobs = [...this.entries.values()].filter(job => !terminal.has(job.state));
    for (const job of liveJobs) this.cancel(job.id);
    await Promise.allSettled(liveJobs.map(job => job.done));
    await this.pendingWrite.catch(() => {});
  }
}
