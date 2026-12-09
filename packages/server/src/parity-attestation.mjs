import { createPublicKey, verify } from 'node:crypto';
import { z } from 'zod';
import { appName, appPredicate, appValue, digestSchema, evaluateAppPredicate } from './app-assertions.mjs';
import { DebuggerError } from './errors.mjs';
import { buildIdSchema } from './evidence/build-identity.mjs';
import { semanticHash } from './evidence/index.mjs';

export const attestationRefSchema = z.string().regex(/^attestation-[a-f0-9]{64}$/);
export const parityRunnerSchema = z.strictObject({ authority: appName, publicKey: digestSchema });
const arm = z.enum(['baseline', 'current']);
export const parityCriterionSchema = z.strictObject({
  criterionId: appName, authority: appName, method: appName, arm, predicate: appPredicate,
});
const payloadSchema = z.strictObject({
  schemaVersion: z.literal(1),
  criteriaRef: z.string().regex(/^criteria-[a-f0-9]{64}$/),
  scenarioHash: digestSchema,
  arm, buildId: buildIdSchema,
  authority: appName, method: appName, criterionId: appName,
  value: appValue,
});
export const attestationSchema = z.strictObject({
  payload: payloadSchema,
  digest: digestSchema,
  signature: z.string().regex(/^[a-f0-9]{128}$/),
});

function matchesScope(payload, criteriaRef, contract, term) {
  return payload.criteriaRef === criteriaRef && payload.scenarioHash === contract.scenarioHash &&
    payload.buildId === contract.armBuildIds?.[term.arm] && payload.arm === term.arm &&
    payload.authority === term.authority && payload.method === term.method && payload.criterionId === term.criterionId;
}

export function validatedAttestation(raw, criteriaRef, contract, trustedRunners) {
  const parsed = attestationSchema.safeParse(raw);
  if (!parsed.success) throw new DebuggerError('INVALID_ARGUMENT');
  const { payload, digest, signature } = parsed.data;
  const term = contract.externalParity?.find(item => matchesScope(payload, criteriaRef, contract, item));
  const pin = contract.parityRunners?.find(item => item.authority === payload.authority);
  if (!term || !pin || !trustedRunners?.some(item => item.authority === pin.authority && item.publicKey === pin.publicKey) ||
      digest !== semanticHash(payload)) throw new DebuggerError('PRECONDITION_FAILED');
  const key = createPublicKey({
    key: Buffer.from('302a300506032b6570032100' + pin.publicKey, 'hex'), type: 'spki', format: 'der',
  });
  if (!verify(null, Buffer.from(digest, 'hex'), key, Buffer.from(signature, 'hex'))) {
    throw new DebuggerError('PRECONDITION_FAILED');
  }
  return parsed.data;
}

export function evaluateExternalParity(contract, attestations) {
  return contract.externalParity?.map(term => {
    const evidence = attestations.filter(({ artifact }) => artifact.payload.criterionId === term.criterionId);
    const results = evidence.map(({ artifact }) => evaluateAppPredicate(artifact.payload.value, term.predicate));
    return {
      criterionId: term.criterionId, authority: term.authority, method: term.method, arm: term.arm,
      status: results.includes('fail') ? 'fail' : results.length && results.every(result => result === 'pass') ? 'pass' : 'inconclusive',
      evidenceRefs: evidence.map(item => item.ref).sort(),
    };
  }) ?? [];
}
