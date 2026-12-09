import { z } from 'zod';

const id = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/);
const text = z.string().min(1).max(512);
const count = z.int().nonnegative();
const ids = z.array(id).max(32);
const reasons = z.array(text).max(64);

export const privateArtifactRefSchema = z.strictObject({
  artifactId: id,
  observationId: id.optional(),
  locator: z.string().regex(/^(row|event|sample|operation|span|signal):[0-9]{1,15}$/).optional(),
});

export const buildIdentitySchema = z.strictObject({
  buildId: id,
  revision: z.string().min(1).max(128).optional(),
  provenance: text,
});

const targetScope = {
  targetId: id.optional(), documentId: id.optional(), isolateId: id.optional(),
  threadId: id.optional(), processId: id.optional(),
};
const runScope = {
  runId: id, scenarioHash: id.optional(), buildId: id.optional(), ...targetScope, clockId: id,
};

export const measurementWindowSchema = z.strictObject({
  ...runScope, windowId: id, kind: z.enum(['run', 'phase', 'frame']),
  definition: id, phaseId: id.optional(), iteration: count.optional(),
  startMs: z.number(), endMs: z.number(),
}).refine(window => window.endMs >= window.startMs, { message: 'Window ends before it starts' });

export const sourceCoverageSchema = z.strictObject({
  sourceId: id, adapterVersion: text,
  status: z.enum(['complete', 'partial', 'unavailable', 'not-applicable']),
  windowId: id.optional(), scope: z.strictObject(targetScope),
  observedCount: count, droppedCount: count.optional(), pendingCount: count.optional(),
  limits: z.record(id, z.union([z.boolean(), z.number(), text])).optional(),
  reasons,
});

const definition = z.strictObject({
  metricId: id, version: id, unit: id, method: text, estimator: text,
  sourceIds: ids, scopeKind: id, requiredWindow: id, minimumSamples: count, comparisonPolicy: id,
});
export const metricDefinitionSchema = definition;
export const metricCatalogSchema = z.strictObject({
  schemaVersion: z.literal(1),
  phaseStages: ids.optional(),
  metrics: z.array(z.discriminatedUnion('verification', [
    definition.extend({
      verification: z.literal('registered'),
      metricIdPattern: text.optional(),
      captureProfiles: ids,
      captureStatus: z.enum(['experimental', 'unavailable']),
      reason: text.optional(),
    }),
    z.strictObject({
      metricId: id, unit: id, estimator: text, sourceIds: ids,
      verification: z.literal('not-verifiable'), reason: text.optional(),
    }),
  ])).max(32),
});

export const metricAssessmentSchema = z.strictObject({
  runId: id, metricId: id, definitionVersion: id, definitionHash: id.optional(),
  included: z.boolean().optional(), exclusionReason: id.optional(),
  eligibility: z.enum(['eligible', 'partial-estimate', 'unavailable', 'ineligible', 'not-applicable']),
  unit: id.optional(), value: z.number().optional(), sampleCount: count.optional(), missingSamples: count.optional(),
  scope: z.strictObject(runScope).optional(), windowId: id.optional(),
  method: text.optional(), estimator: text.optional(), captureFingerprint: id.optional(),
  quality: z.enum(['direct', 'derived', 'sampled', 'proxy', 'application-reported']).optional(),
  requiredSources: ids, reasons, limitations: reasons,
  sourceRefs: z.array(privateArtifactRefSchema).max(32),
  sourceCoverageRefs: z.array(z.strictObject({ artifactId: id, sourceId: id })).max(32),
  evidenceRefs: z.array(privateArtifactRefSchema).max(32),
});

export const errorSchema = z.strictObject({ code: z.string().max(64), message: z.string().max(256), retryable: z.boolean() });
