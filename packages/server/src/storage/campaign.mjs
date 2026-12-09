import { z } from 'zod';
import { armSchema } from '../analysis/criteria.mjs';
import { evidenceError, semanticHash } from '../evidence/index.mjs';

const object = value => z.strictObject(value);
const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/);
const campaignId = z.string().regex(/^campaign-[a-f0-9]{64}$/);
const runId = z.string().regex(/^run-[a-f0-9-]{36}$/);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const code = z.string().regex(/^[A-Z][A-Z_]{3,30}$/);
const workUnits = z.int().min(1).max(300);
const seed = z.int().min(0).max(2 ** 32 - 1);
const actionId = z.string().regex(/^campaign-action-[a-f0-9]{64}$/);
const foundation = { researchId: z.string().regex(/^research-[a-f0-9]{64}$/), expectedRevision: z.int().min(1).max(1024),
  requestId: id.optional() };
const live = { ...foundation, sessionId: z.string().regex(/^session-[a-f0-9-]{36}$/) };

export const campaignActionSchema = z.discriminatedUnion('operation', [
  object({ operation: z.literal('plan'), ...foundation, seed, maxWorkUnits: workUnits, readinessStepId: id }),
  object({ operation: z.literal('preflight'), ...live, arm: armSchema, remediationId: id.optional() }),
  object({ operation: z.literal('step'), ...live }),
  object({ operation: z.literal('resume'), ...foundation }),
]);

const plan = { campaignId, seed, maxWorkUnits: workUnits, readinessStepId: id, warmupRuns: z.int().min(0).max(5),
  schedule: z.array(armSchema).min(2).max(40) };
const started = { actionId, kind: z.enum(['preflight', 'step']), arm: armSchema, environment: hash,
  reservedUnits: workUnits, remediationId: id.optional(), journalAttemptId: z.string().regex(/^attempt-[a-f0-9]{64}$/).optional() };
const finished = { actionId, outcome: z.enum(['passed', 'failed', 'partial', 'interrupted']), usedUnits: workUnits,
  reason: code.optional(), runId: runId.optional(),
  diagnostic: object({ documentObserved: z.boolean(), navigationEpoch: z.int().nonnegative().optional(), readinessStepId: id }).optional() };
export const campaignEventSchemas = [
  object({ type: z.literal('campaign-planned'), ...plan }),
  object({ type: z.literal('campaign-action-started'), ...started }),
  object({ type: z.literal('campaign-action-finished'), ...finished }),
];

export const campaignSummarySchema = object({ ...plan, consumedUnits: z.int().min(0).max(300),
  ready: z.array(armSchema).max(2), nextArm: armSchema.optional(), pending: object(started).optional(),
  readinessEnvironments: object({ baseline: hash.optional(), current: hash.optional() }),
  circuitOpen: z.boolean(), needsRemediation: z.boolean(), failureStreak: z.int().nonnegative(),
  remediationId: id.optional(), lastFailure: hash.optional(), completedSteps: z.int().min(0).max(40),
  lastAction: object({ ...started, ...finished }).optional(),
});

export function armSchedule(randomSeed, pairs) {
  return Array.from({ length: pairs }, (_, index) => {
    const reverse = Number.parseInt(semanticHash([randomSeed, index]).at(-1), 16) % 2 !== 0;
    return reverse ? ['current', 'baseline'] : ['baseline', 'current'];
  }).flat();
}

export function campaignState(events) {
  const experiment = events.findLastIndex(event => event.data.type === 'experiment-registered');
  let state;
  for (const { data: { type, ...data } } of events.slice(experiment + 1)) {
    if (type === 'campaign-planned') {
      state = { ...data, consumedUnits: 0, ready: [], readinessEnvironments: {}, completedSteps: 0,
        circuitOpen: false, needsRemediation: false, failureStreak: 0 };
    }
    if (!state) continue;
    if (type === 'campaign-action-started') {
      state.pending = data;
      state.consumedUnits += data.reservedUnits;
      if (data.remediationId && data.remediationId !== state.remediationId) {
        state.remediationId = data.remediationId;
        state.ready = [];
        state.readinessEnvironments = {};
      }
    }
    if (type !== 'campaign-action-finished') continue;
    const pending = state.pending;
    if (!pending || pending.actionId !== data.actionId) throw evidenceError('UNSAFE_ARTIFACT', 'Campaign checkpoint does not match its outcome');
    state.pending = undefined;
    state.lastAction = { ...pending, ...data };
    state.consumedUnits -= pending.reservedUnits - data.usedUnits;
    if (pending.kind === 'step' && data.runId) state.completedSteps++;
    if (data.outcome === 'passed') {
      if (pending.kind === 'preflight') {
        if (!state.ready.includes(pending.arm)) state.ready.push(pending.arm);
        state.readinessEnvironments[pending.arm] = pending.environment;
      }
      if (!state.circuitOpen || state.ready.length === 2) {
        state.circuitOpen = false;
        state.needsRemediation = false;
        state.failureStreak = 0;
        state.lastFailure = undefined;
      }
    } else {
      const signature = semanticHash([pending.kind, pending.environment, data.reason ?? 'CAPTURE_FAILED']);
      state.failureStreak = signature === state.lastFailure ? state.failureStreak + 1 : 1;
      state.lastFailure = signature;
      state.circuitOpen ||= state.failureStreak >= 2 || data.outcome === 'interrupted' ||
        !['TIMEOUT', 'CAPTURE_FAILED', 'PRECONDITION_FAILED'].includes(data.reason ?? 'CAPTURE_FAILED');
      state.needsRemediation = true;
      state.ready = [];
      state.readinessEnvironments = {};
    }
  }
  return state && { ...state, nextArm: state.schedule[state.completedSteps] };
}
