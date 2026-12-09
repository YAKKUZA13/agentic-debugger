import { z } from 'zod';
import { createHash } from 'node:crypto';
import { condition, identifier, locator, scenarioSchema } from './scenario.mjs';

export const memoryVersion = 'cdp-main-isolate-heap-v1';
export const memoryArtifactId = /^artifact-[a-f0-9]{64}$/;
export const memorySnapshotLimit = 64 * 1024 * 1024;
export const memoryAnalysisByteLimit = 24 * 1024 * 1024;
export const heapCategories = ['hidden', 'array', 'string', 'object', 'code', 'closure', 'regexp', 'number',
  'native', 'synthetic', 'concatenated string', 'sliced string', 'symbol', 'bigint', 'object shape', 'other'];
export const heapOwnerApproval = /^artifact-[a-f0-9]{64}:S[012]:(?:class|edge):[A-Za-z_$][A-Za-z0-9_$]{0,63}$/;
export const heapAggregateMethod = 'v8-self-size-v1';
export const heapAggregateLimits = Object.freeze({ maxNodes: 600_000, maxEdges: 3_000_000,
  maxStrings: 500_000, maxStringLength: 65_536, maxOptInStringLength: 1_048_576,
  maxOptInLongStringUnits: 4_194_304, maxClasses: 100_000, oldSpaceMiB: 384,
  maxOutputBytes: 16 * 1024, deadlineMs: 20_000 });
export const memorySampleLimit = 8 * 1024 * 1024;
export const allocationVersion = 'cdp-allocation-sampling-v2';
export const allocationLimits = Object.freeze({ durationMs: 20_000, nodes: 40_000, samples: 100_000,
  depth: 64, bytes: memorySampleLimit, startMs: 3000, stopMs: 7500, cleanupMs: 2500 });
export const allocationInclusion = z.enum(['live-only', 'minor-and-major']);
export const allocationInterval = z.int().min(16384).max(1048576);
export const allocationMetadataSchema = z.object({
  inclusion: allocationInclusion, samplingInterval: allocationInterval, samplingMs: z.number().nonnegative(),
});
export const allocationBudgetSchema = z.strictObject({
  maxProfileBytes: z.int().min(1024).max(memorySampleLimit).optional(),
  estimatedAllocationBytesPerSecond: z.int().positive().optional(),
});
export const allocationFailureSchema = z.strictObject({
  stage: z.enum(['preflight', 'start', 'workload', 'stop', 'validate', 'normalize', 'serialize-store', 'checkpoint', 'cleanup']),
  code: z.string().regex(/^[A-Z_]{1,48}$/),
  reason: z.enum(['deadline', 'cancelled', 'storage-space', 'target-preflight-failed', 'timing-profile-conflict',
    'workload-duration-limit', 'estimated-sample-limit', 'estimated-profile-bytes-limit', 'artifact-reservation-failed',
    'protocol-descriptor-unavailable', 'inclusion-flags-unavailable', 'sampling-start-failed', 'workload-failed',
    'workload-did-not-pass', 'sampling-stop-failed', 'profile-validation-failed', 'malformed-profile', 'missing-samples',
    'malformed-node', 'malformed-sample', 'unknown-sample-node', 'invalid-sample-weight', 'node-limit', 'sample-limit',
    'depth-limit', 'profile-bytes-limit', 'scope-mismatch', 'profile-store-failed', 'profile-checkpoint-failed',
    'profile-normalization-failed', 'profiler-cleanup-failed', 'manifest-store-failed']),
  limit: z.number().nonnegative().optional(), observed: z.number().nonnegative().optional(),
  retry: z.enum(['explicit-new-capture', 'adjust-budget-and-register', 'offline-replay']),
  scope: z.literal('main-isolate'), inclusion: allocationInclusion, samplingInterval: allocationInterval,
  methodFingerprint: z.string().regex(/^allocation-[a-f0-9]{64}$/),
  artifactRefs: z.array(z.string().regex(memoryArtifactId)).max(1),
});
export function allocationFingerprint(inclusion, interval) {
  return 'allocation-' + createHash('sha256').update(JSON.stringify([allocationVersion, 'main-isolate', inclusion, interval])).digest('hex');
}
export function allocationPreflight({ durationMs, inclusion, samplingInterval, budget }, availableBytes = memorySampleLimit) {
  const maxProfileBytes = Math.min(availableBytes, budget?.maxProfileBytes ?? memorySampleLimit);
  const rate = budget?.estimatedAllocationBytesPerSecond;
  // Planning heuristic for sample records and call tree overhead. CDP returns a complete response.
  const estimatedSamples = rate === undefined ? undefined : Math.ceil(rate * durationMs / 1000 / samplingInterval);
  const estimatedProfileBytes = estimatedSamples === undefined ? undefined : 1024 + estimatedSamples * 512;
  const violation = durationMs > allocationLimits.durationMs ? { reason: 'workload-duration-limit', limit: allocationLimits.durationMs, observed: durationMs }
    : estimatedSamples > allocationLimits.samples ? { reason: 'estimated-sample-limit', limit: allocationLimits.samples, observed: estimatedSamples }
    : estimatedProfileBytes > maxProfileBytes ? { reason: 'estimated-profile-bytes-limit', limit: maxProfileBytes, observed: estimatedProfileBytes }
    : undefined;
  return { durationMs, inclusion, samplingInterval, maxProfileBytes, estimatedSamples, estimatedProfileBytes, violation,
    methodFingerprint: allocationFingerprint(inclusion, samplingInterval) };
}

export const memoryStages = ['S0', 'S1', 'S2'];
export const memoryAnalyzerVersion = '1.14.0';
const object = value => z.strictObject(value);
const id = z.string().regex(memoryArtifactId);
const captureFields = { sessionId: identifier, target: z.literal('main').default('main'), requestId: z.string().min(1).max(128).optional() };
const gc = z.enum(['snapshot-default', 'explicit-before-each']).default('snapshot-default');
const snapshotPredicate = z.union([condition, object({
  kind: z.literal('appCounter'), locator, value: z.int().nonnegative(),
})]);
const readiness = object({
  predicates: z.array(snapshotPredicate).min(1).max(16),
  timeoutMs: z.int().min(1).max(20_000).default(5000),
  stableMs: z.int().min(0).max(5000).default(250),
}).refine(gate => gate.stableMs < gate.timeoutMs, 'Stability window must fit inside the readiness deadline');

export const snapshotPhases = ['reset', 'prepare', 'readiness', 'S0', 'load', 'S1', 'cleanup', 'postCleanup', 'S2'];
export const snapshotLifecycleSummary = object({
  phase: z.enum(snapshotPhases),
  elapsedMs: z.number().nonnegative(),
  completedLoads: z.int().min(0).max(20),
  repeats: z.int().min(1).max(20),
  gc,
  readinessVerified: z.boolean(),
  postCleanupVerified: z.boolean(),
  planHash: z.string().regex(/^[a-f0-9]{64}$/),
});

const ref = object({ artifactId: id, stage: z.enum(memoryStages).default('S0') });
const page = { page: z.int().min(0).max(500).default(0), limit: z.int().min(1).max(20).default(12) };
const offlinePage = { ...page, method: z.enum(['devtools', heapAggregateMethod]).default('devtools'),
  cursor: z.string().regex(/^[0-9]{1,6}\.[a-f0-9]{32}$/).optional() };
const classReference = z.string().regex(/^class-[a-f0-9]{32}$/);
const nodeReference = z.string().regex(/^node-[a-f0-9]{32}$/);
const heapDetail = z.enum(['sanitized', 'owner']).default('sanitized');
const referenceQuery = { snapshot: ref, method: z.literal(heapAggregateMethod).default(heapAggregateMethod), detail: heapDetail };
const match = z.string().min(1).max(80).optional();

export const memoryActionSchema = z.discriminatedUnion('mode', [
  object({ mode: z.literal('snapshot'), ...captureFields, gc }),
  object({ mode: z.literal('sampling'), ...captureFields, scenario: scenarioSchema,
    samplingInterval: allocationInterval.default(32768),
    inclusion: allocationInclusion.default('live-only'), budget: allocationBudgetSchema.optional() }),
  object({ mode: z.literal('three-snapshots'), ...captureFields, gc, load: scenarioSchema, cleanup: scenarioSchema,
    prepare: scenarioSchema.optional(), readiness: readiness.optional(), postCleanup: readiness.optional(),
    repeats: z.int().min(1).max(20).default(10) }),
  object({ mode: z.literal('allocation-replay'), profile: ref, ...page, page: z.int().min(0).max(allocationLimits.nodes - 1).default(0),
    symbolize: z.literal(true).optional(), symbolView: z.enum(['frames', 'stacks']).optional(),
    topK: z.int().min(1).max(1000).optional(), cursor: z.string().max(200).optional() }),
  object({ mode: z.literal('read'), artifactId: id }),
  object({ mode: z.literal('classes'), snapshot: ref, matchClass: match, ...offlinePage }),
  object({ mode: z.literal('search'), ...referenceQuery, category: z.enum(heapCategories).optional(),
    classRef: classReference.optional(), ...page, cursor: offlinePage.cursor }),
  z.discriminatedUnion('referenceKind', [
    object({ mode: z.literal('resolve'), ...referenceQuery, referenceKind: z.literal('class'), classRef: classReference }),
    object({ mode: z.literal('resolve'), ...referenceQuery, referenceKind: z.literal('node'), nodeRef: nodeReference,
      ...page, cursor: offlinePage.cursor }),
  ]),
  object({ mode: z.literal('instances'), snapshot: ref, classId: z.int().nonnegative().optional(),
    classRef: z.string().regex(/^class-[a-f0-9]{32}$/).optional(), ...offlinePage }),
  object({ mode: z.literal('compare'), baseline: ref, current: ref, matchClass: match, ...offlinePage }),
  object({ mode: z.literal('survivors'), baseline: ref, current: ref, matchClass: z.string().min(1).max(80),
    ...offlinePage }),
  object({ mode: z.literal('node'), snapshot: ref, method: z.literal(heapAggregateMethod).default(heapAggregateMethod),
    nodeId: z.int().nonnegative(), nodeRef: z.string().regex(/^node-[a-f0-9]{32}$/) }),
  object({ mode: z.literal('dominators'), snapshot: ref, nodeId: z.int().nonnegative(), ...page }),
  object({ mode: z.literal('retainers'), snapshot: ref, nodeId: z.int().nonnegative(),
    maxDepth: z.int().min(1).max(12).default(6), maxNodes: z.int().min(1).max(64).default(24), matchEdge: match }),
]).superRefine((args, ctx) => {
  if (args.mode === 'allocation-replay') {
    if (args.symbolize ? args.page !== 0 : args.cursor !== undefined || args.topK !== undefined || args.symbolView !== undefined) {
      ctx.addIssue({ code: 'custom', message: 'Checked allocation replay uses cursor pagination' });
    }
    return;
  }
  const invalidCursor = args.cursor !== undefined && (args.method !== heapAggregateMethod || args.page !== 0);
  const invalidClass = args.mode === 'instances' && ((args.classId === undefined) === (args.classRef === undefined) ||
    args.classRef !== undefined && args.method !== heapAggregateMethod);
  const invalidSurvivorPage = args.mode === 'survivors' && args.method === 'devtools' && args.page !== 0;
  if (invalidCursor || invalidClass || invalidSurvivorPage) ctx.addIssue({ code: 'custom', message: 'Invalid heap query scope' });
});

export function isMemoryCapture(mode) {
  return mode === 'snapshot' || mode === 'sampling' || mode === 'three-snapshots';
}
