import { z } from 'zod';

export const digestPattern = /^[a-f0-9]{64}$/;
export const digestSchema = z.string().regex(digestPattern);
export const appBackend = z.enum(['webmcp', 'third-party']);
export const appNamePattern = /^[a-zA-Z][a-zA-Z0-9._-]{0,63}$/;
export const appName = z.string().regex(appNamePattern);
export const appValue = z.union([z.number(), z.boolean(), digestSchema]);

export const appPredicate = z.discriminatedUnion('operator', [
  z.strictObject({ operator: z.literal('equals'), expected: appValue }),
  z.strictObject({ operator: z.literal('within'), expected: z.number(), tolerance: z.number().nonnegative() }),
]);

export function evaluateAppPredicate(value, predicate) {
  if (typeof value !== typeof predicate.expected) return 'inconclusive';
  const matches = predicate.operator === 'equals' ? value === predicate.expected
    : Math.abs(value - predicate.expected) <= predicate.tolerance;
  return matches ? 'pass' : 'fail';
}

export const appAssertionFields = {
  kind: z.literal('appMeasurement'),
  origin: z.string().max(256).refine(value => {
    try {
      const url = new URL(value);
      return ['http:', 'https:'].includes(url.protocol) && value === url.origin;
    } catch { return false; }
  }),
  path: z.string().max(1024).regex(/^\/(?!\/)[^?#\\]*$/),
  backend: appBackend,
  name: appName,
  inputSchemaHash: digestSchema,
  outputSchemaHash: digestSchema.nullable(),
  measurement: appName,
  predicate: appPredicate,
};
