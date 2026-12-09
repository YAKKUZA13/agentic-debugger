import type { z } from 'zod';
import type {
  buildIdentitySchema, errorSchema, measurementWindowSchema, metricAssessmentSchema,
  metricCatalogSchema, metricDefinitionSchema, privateArtifactRefSchema, sourceCoverageSchema,
} from './measurement-contract.mjs';

export type BuildIdentity = z.infer<typeof buildIdentitySchema>;
export type JobError = z.infer<typeof errorSchema>;
export type MeasurementWindow = z.infer<typeof measurementWindowSchema>;
export type MetricAssessment = z.infer<typeof metricAssessmentSchema>;
export type MetricCatalog = z.infer<typeof metricCatalogSchema>;
export type MetricDefinition = z.infer<typeof metricDefinitionSchema>;
export type PrivateArtifactRef = z.infer<typeof privateArtifactRefSchema>;
export type SourceCoverage = z.infer<typeof sourceCoverageSchema>;
