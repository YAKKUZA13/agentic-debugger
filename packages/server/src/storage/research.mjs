import { z } from 'zod';
import { armSchema, criteriaRefSchema } from '../analysis/criteria.mjs';
import { evidenceError, semanticHash } from '../evidence/index.mjs';
import { campaignEventSchemas, campaignState, campaignSummarySchema } from './campaign.mjs';

const object = value => z.strictObject(value);
const text = max => z.string().trim().min(1).max(max);
const hash = z.string().regex(/^[0-9a-f]{64}$/);
export const maxResearchEvents = 1024;
export const researchEventBytes = 8192;
export const researchIdSchema = z.string().regex(/^research-[0-9a-f]{64}$/);
const eventId = z.string().regex(/^event-[0-9a-f]{64}$/);
const runId = z.string().regex(/^run-[a-f0-9-]{36}$/);
const refId = z.string().regex(/^(?:run|artifact|report|obs|finding)-[A-Za-z0-9-]{16,96}$/);
const evidenceRef = object({ runId, refId });
const count = z.int().min(1).max(maxResearchEvents);
const requestId = text(128).optional();
const status = z.enum(['defined', 'investigating', 'experiment-planned', 'executing', 'paused', 'interrupted', 'evaluated', 'conclusion', 'inconclusive']);
const definition = { goal: text(512), symptom: text(384).optional() };
const hypothesis = { statement: text(768), evidenceRefs: z.array(evidenceRef).max(12).default([]) };
const actor = z.enum(['mcp-client', 'diagnostic-server']);
const sessionId = z.string().regex(/^session-[a-f0-9-]{36}$/);
const verificationId = z.string().regex(/^verification-[0-9a-f]{64}$/);
const planBudget = z.int().min(1000).max(3600000);
const outcome = z.enum(['completed', 'partial', 'failed', 'cancelled', 'interrupted', 'reservation-unavailable']);
const attemptId = z.string().regex(/^attempt-[0-9a-f]{64}$/);
const attempt = { attemptId, arm: armSchema, reservedIndex: z.int().min(1).max(20), sessionId: sessionId.optional() };
const plan = { criteriaId: criteriaRefSchema, criteriaHash: hash, experimentId: z.string().regex(/^experiment-[a-f0-9-]{36}$/),
  scenarioId: z.string().regex(/^scenario-[a-f0-9]{64}$/), maxWallMs: planBudget,
  attemptsPerArm: z.int().min(1).max(20) };
const mutate = { researchId: researchIdSchema, expectedRevision: count, requestId };
const terminal = z.enum(['pass', 'fail', 'inconclusive']);

export const researchActionSchema = z.union([
  object({ operation: z.literal('create'), ...definition, requestId }),
  object({ operation: z.literal('read'), researchId: researchIdSchema,
    afterSequence: z.int().min(0).max(maxResearchEvents).default(0), limit: z.int().min(1).max(3).default(3) }),
  object({ operation: z.literal('appendHypothesis'), ...mutate, ...hypothesis }),
  object({ operation: z.literal('registerExperiment'), ...mutate, criteriaId: criteriaRefSchema, maxWallMs: planBudget.default(600000) }),
  object({ operation: z.literal('checkpoint'), ...mutate, phase: z.literal('paused') }),
  object({ operation: z.literal('checkpoint'), ...mutate, phase: z.literal('attempt-started'), arm: armSchema, sessionId: sessionId.optional() }),
  object({ operation: z.literal('resume'), ...mutate }),
  object({ operation: z.literal('finish'), ...mutate, verificationId }),
]);

const eventDataSchema = z.discriminatedUnion('type', [
  object({ type: z.literal('defined'), ...definition }),
  object({ type: z.literal('hypothesis'), ...hypothesis }),
  object({ type: z.literal('experiment-registered'), ...plan }),
  object({ type: z.literal('paused') }),
  object({ type: z.literal('attempt-started'), ...attempt }),
  object({ type: z.literal('resumed'), budgetExhausted: z.boolean(), needsSession: z.boolean(),
    reconciled: object({ ...attempt, runId: runId.optional(), outcome }).optional() }),
  object({ type: z.literal('finished'), verificationId, verdict: terminal }),
  ...campaignEventSchemas,
]);

const eventSchema = object({ schemaVersion: z.literal(1), researchId: researchIdSchema, eventId, sequence: count,
  createdAt: z.iso.datetime(), actor, previousEventId: eventId.nullable(), data: eventDataSchema,
  requestKey: hash.optional(), requestHash: hash.optional() });
const summary = object({ researchId: researchIdSchema, revision: count, status, ...definition,
  hypothesisCount: z.int().min(0).max(maxResearchEvents), updatedAt: z.iso.datetime(), lastEventId: eventId,
  experiment: object({ ...plan, startedAt: z.iso.datetime(), remainingWallMs: z.int().nonnegative(),
    needsSession: z.boolean(),
    pending: object(attempt).optional(), lastReconciliation: object({ ...attempt, runId: runId.optional(), outcome }).optional(),
    verification: object({ verificationId, verdict: terminal }).optional(),
    nextAllowedActions: z.array(z.enum(['preflight', 'resume', 'inspect-attempt', 'finish', 'registerExperiment'])).max(4),
  }).optional(), campaign: campaignSummarySchema.optional() });
const eventView = eventSchema.omit({ researchId: true, requestKey: true, requestHash: true });

export const researchResultSchema = z.discriminatedUnion('operation', [
  object({ operation: z.literal('create'), researchId: researchIdSchema, revision: count, eventId }),
  object({ operation: z.literal('appendHypothesis'), researchId: researchIdSchema, revision: count, eventId }),
  object({ operation: z.literal('registerExperiment'), researchId: researchIdSchema, revision: count, eventId }),
  object({ operation: z.literal('checkpoint'), researchId: researchIdSchema, revision: count, eventId }),
  object({ operation: z.literal('resume'), researchId: researchIdSchema, revision: count, eventId }),
  object({ operation: z.literal('finish'), researchId: researchIdSchema, revision: count, eventId }),
  object({ operation: z.literal('read'), summary, events: z.array(eventView).max(3), nextSequence: count.optional() }),
]);

export function journalEvent(researchId, previous, data, actorName, request) {
  const body = { schemaVersion: 1, researchId, sequence: (previous?.sequence ?? 0) + 1,
    previousEventId: previous?.eventId ?? null, actor: actorName, createdAt: new Date().toISOString(), data,
    ...(request && { requestKey: request.key, requestHash: request.hash }) };
  const parsed = eventSchema.safeParse({ ...body, eventId: `event-${semanticHash(body)}` });
  if (!parsed.success) throw evidenceError('INVALID_ARGUMENT', 'Invalid research event');
  return parsed.data;
}

export function checkJournalEvent(value, researchId, previous) {
  const parsed = eventSchema.safeParse(value);
  if (parsed.success) {
    const { eventId: id, ...body } = parsed.data;
    if (body.researchId === researchId && body.sequence === (previous?.sequence ?? 0) + 1 &&
        body.previousEventId === (previous?.eventId ?? null) && (body.data.type === 'defined') === !previous &&
        Boolean(body.requestKey) === Boolean(body.requestHash) && id === `event-${semanticHash(body)}`) return parsed.data;
  }
  throw evidenceError('UNSAFE_ARTIFACT', 'Research journal event cannot be verified');
}

export function experimentState(events, now = Date.now()) {
  const index = events.findLastIndex(event => event.data.type === 'experiment-registered');
  if (index < 0) return undefined;
  const { data: { type, ...experiment }, createdAt: startedAt } = events[index];
  const elapsed = now - Date.parse(startedAt);
  const remainingWallMs = elapsed < 0 ? 0 : Math.max(0, experiment.maxWallMs - elapsed);
  let state = 'experiment-planned';
  let pending;
  let lastReconciliation;
  let verification;
  let needsSession = true;
  for (const { data: { type, ...data } } of events.slice(index + 1)) {
    switch (type) {
      case 'paused': state = 'paused'; break;
      case 'attempt-started': state = 'executing'; pending = data; needsSession = !data.sessionId; break;
      case 'resumed':
        pending = undefined;
        needsSession = data.needsSession;
        if (data.reconciled) lastReconciliation = data.reconciled;
        state = data.budgetExhausted ? 'inconclusive' : !data.reconciled ? 'experiment-planned'
          : ['interrupted', 'reservation-unavailable'].includes(data.reconciled.outcome) ? 'interrupted' : 'evaluated';
        break;
      case 'finished': state = 'conclusion'; verification = data; break;
    }
  }
  const nextAllowedActions = state === 'conclusion' || state === 'inconclusive' ? ['registerExperiment']
    : state === 'executing' ? ['inspect-attempt', 'resume'] : state === 'paused' ? ['resume'] : ['preflight', 'finish'];
  return { state, publicState: { ...experiment, startedAt, remainingWallMs, needsSession, pending, lastReconciliation, verification, nextAllowedActions } };
}

export function journalResponse(events, action) {
  const { goal, symptom } = events[0].data;
  const last = events.at(-1);
  const page = events.slice(action.afterSequence, action.afterSequence + action.limit);
  const hypotheses = events.filter(event => event.data.type === 'hypothesis').length;
  const experiment = experimentState(events);
  return {
    operation: 'read',
    summary: { researchId: last.researchId, revision: last.sequence, goal, symptom,
      status: experiment?.state ?? (hypotheses ? 'investigating' : 'defined'), hypothesisCount: hypotheses,
      updatedAt: last.createdAt, lastEventId: last.eventId, experiment: experiment?.publicState, campaign: campaignState(events) },
    events: page.map(({ researchId, requestKey, requestHash, ...publicEvent }) => publicEvent),
    ...(page.length && page.at(-1).sequence < last.sequence && { nextSequence: page.at(-1).sequence }),
  };
}
