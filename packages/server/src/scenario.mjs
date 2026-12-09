import { z } from 'zod';
import { appAssertionFields } from './app-assertions.mjs';
import { maxFrameIntervals } from './frame-collector.mjs';
import { DebuggerError } from './errors.mjs';

const object = value => z.strictObject(value);
const text = (max = 256) => z.string().min(1).max(max);
export const identifier = text(128).regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/);
export const urlSchema = text(2048);

export const locator = z.union([
  object({ css: text(512) }),
  object({ testId: text(128) }),
  object({ role: text(48).regex(/^[a-z][a-z-]*$/), name: text(256) }),
]);

const conditions = [
  { kind: z.literal('visible'), locator },
  { kind: z.literal('textVisible'), text: text(512) },
  { kind: z.literal('elementCount'), locator, count: z.int().min(0).max(1000) },
  { kind: z.literal('urlPath'), path: text(1024).regex(/^\/(?!\/)[^?#\\]*$/) },
  { kind: z.literal('noPageErrors') },
];

export const condition = z.discriminatedUnion('kind', conditions.map(shape => object(shape)));
const assertion = z.discriminatedUnion('kind', [...conditions, appAssertionFields].map(shape => object({ id: identifier, ...shape })));
const stepFields = { id: identifier, timeoutMs: z.int().min(1).max(30_000).default(5_000) };
const step = z.discriminatedUnion('action', [
  object({ ...stepFields, action: z.literal('navigate'), url: urlSchema }),
  object({ ...stepFields, action: z.literal('reload') }),
  object({ ...stepFields, action: z.literal('click'), locator }),
  object({ ...stepFields, action: z.literal('fill'), locator, value: z.string().max(2048) }),
  object({ ...stepFields, action: z.literal('pressKey'), locator: locator.optional(), key: text(64).regex(/^[A-Za-z0-9+_-]+$/) }),
  object({ ...stepFields, action: z.literal('waitFor'), condition }),
]);

const uniqueIds = entries => new Set(entries.map(entry => entry.id)).size === entries.length;

const scenarioFields = {
  name: text(128),
  startUrl: urlSchema,
  reset: object({ mode: z.literal('reload'), cache: z.enum(['warm', 'cold']) }).default({ mode: 'reload', cache: 'warm' }),
  viewport: object({ width: z.int().min(200).max(2560), height: z.int().min(200).max(2160) }).default({ width: 1280, height: 800 }),
  steps: z.array(step).min(1).max(64).refine(uniqueIds, 'Step IDs must be unique'),
  assertions: z.array(assertion).max(32).refine(uniqueIds, 'Assertion IDs must be unique').default([]),
  measurement: object({
    frames: object({
      maxIntervals: z.int().min(1).max(maxFrameIntervals).default(maxFrameIntervals),
      maxDurationMs: z.int().min(1).max(60_000).default(60_000),
      sampleEvery: z.int().min(1).max(100).default(1),
      precisionDigits: z.union([z.literal('native'), z.int().min(0).max(3)]).default('native'),
      thresholdMs: z.number().positive().max(60_000).optional(),
    }).optional(),
    warmupRuns: z.int().min(0).max(5).default(0),
    settleMs: z.int().min(0).max(5_000).default(250),
    maxCaptureMs: z.int().min(1_000).max(60_000).default(20_000),
  }).prefault({}),
};

export const phaseId = text(48).regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/);
export const phaseKinds = ['setup', 'readiness', 'workload', 'settle', 'finalize'];
const phase = object({
  id: phaseId,
  kind: z.enum(phaseKinds),
  stepIds: z.array(identifier).min(1).max(64),
});
export const scenarioSchema = object({
  schemaVersion: z.union([z.literal(1), z.literal(2)]),
  ...scenarioFields,
  repeat: z.int().min(1).max(20).optional().describe('Scenario v2 only. Defaults to one iteration.'),
  phases: z.array(phase).min(1).max(16).refine(uniqueIds, 'Phase IDs must be unique')
    .optional().describe('Required in scenario v2. Each step belongs to exactly one ordered phase.'),
}).superRefine((scenario, context) => {
  if (scenario.schemaVersion === 1) {
    if (scenario.phases !== undefined || scenario.repeat !== undefined) {
      context.addIssue({ code: 'custom', path: ['schemaVersion'], message: 'Phases and repeat require scenario v2' });
    }
    return;
  }
  if (!scenario.phases) {
    context.addIssue({ code: 'custom', path: ['phases'], message: 'Scenario v2 requires phases' });
    return;
  }
  const stepIds = scenario.phases.flatMap(item => item.stepIds);
  if (stepIds.length !== scenario.steps.length || new Set(stepIds).size !== stepIds.length ||
      scenario.steps.some(step => !stepIds.includes(step.id))) {
    context.addIssue({ code: 'custom', path: ['phases'], message: 'Phases must assign each declared step exactly once' });
  }
  if (!scenario.phases.some(item => item.kind === 'workload')) {
    context.addIssue({ code: 'custom', path: ['phases'], message: 'A workload phase is required' });
  }
}).transform(scenario => scenario.schemaVersion === 2 ? { ...scenario, repeat: scenario.repeat ?? 1 } : scenario);

const loopback = new Set(['localhost', '127.0.0.1', '[::1]']);

export function validateTarget(value, allowedOrigins = []) {
  let url;
  try { url = new URL(value); } catch { throw new DebuggerError('INVALID_ARGUMENT'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new DebuggerError('TARGET_NOT_ALLOWED');
  if (!loopback.has(url.hostname) && !allowedOrigins.includes(url.origin)) throw new DebuggerError('TARGET_NOT_ALLOWED');
  return url;
}

export function validateScenarioTargets(scenario, currentUrl, allowedOrigins) {
  const start = validateTarget(scenario.startUrl, allowedOrigins);
  const current = validateTarget(currentUrl, allowedOrigins);
  if (start.origin !== current.origin && !allowedOrigins.includes(start.origin)) throw new DebuggerError('TARGET_NOT_ALLOWED');
  for (const step of scenario.steps) {
    if (step.action !== 'navigate') continue;
    const target = validateTarget(step.url, allowedOrigins);
    if (target.origin !== start.origin && !allowedOrigins.includes(target.origin)) throw new DebuggerError('TARGET_NOT_ALLOWED');
  }
}
