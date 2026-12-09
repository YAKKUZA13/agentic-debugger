import { isAbsolute, resolve } from 'node:path';
import { z } from 'zod';
import { hashBytes } from '../../packages/server/src/evidence/index.mjs';
import { comparePosition, readBoundedFile, staticPath, staticSourcePath } from '../../packages/server/src/static-index.mjs';

const maxBytes = 1024 * 1024;
const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const token = z.string().regex(/^[\w][\w.:-]{0,127}$/);
const file = z.string().refine(value => staticPath(value) && staticSourcePath.test(value));
const position = z.strictObject({ line: z.int().positive(), column: z.int().positive() });
const location = z.strictObject({ file, start: position, end: position })
  .refine(({ start, end }) => comparePosition(start, end) < 0);
const finding = z.strictObject({
  queryId: z.enum(['ad36/allocation-in-loop', 'ad36/webgl-sync-readback']),
  location,
  related: z.array(location).max(8),
});
const document = z.strictObject({
  schemaVersion: z.literal(1),
  provenance: z.strictObject({
    engine: z.literal('codeql'),
    cliVersion: token,
    queryVersion: token,
    packSha256: sha256,
    revision: token,
    sourceManifestSha256: sha256,
  }),
  coverage: z.strictObject({
    requested: z.array(file).min(1).max(5000),
    extracted: z.array(file).max(5000),
  }),
  findings: z.array(finding).max(2000),
});
const approvalSchema = z.strictObject({
  path: z.string().refine(value => isAbsolute(value) && resolve(value) === value),
  sha256,
});
const pageSchema = z.strictObject({
  offset: z.int().min(0).max(2000).default(0),
  limit: z.int().min(1).max(100).default(50),
});

// Approval comes from the local operator after reviewing the sanitized export and its provenance.
export async function importFindings(approval, { signal, ...page } = {}) {
  signal?.throwIfAborted();
  const { path, sha256: expectedDigest } = approvalSchema.parse(approval);
  const { offset, limit } = pageSchema.parse(page);
  let bytes;
  try {
    bytes = await readBoundedFile(path, maxBytes);
  } catch {
    throw new Error('The approved findings file could not be read within the import bounds');
  }
  signal?.throwIfAborted();
  if (hashBytes(bytes) !== expectedDigest) throw new Error('Findings digest does not match approval');

  let result;
  try {
    result = document.parse(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)));
  } catch {
    throw new Error('Invalid sanitized findings document');
  }
  const { requested, extracted } = result.coverage;
  const requestedFiles = new Set(requested);
  const extractedFiles = new Set(extracted);
  if (requestedFiles.size !== requested.length || extractedFiles.size !== extracted.length ||
      extracted.some(name => !requestedFiles.has(name)) ||
      result.findings.some(row => [row.location, ...row.related].some(item => !extractedFiles.has(item.file)))) {
    throw new Error('Findings do not match declared source coverage');
  }

  const total = result.findings.length;
  return {
    kind: 'static-candidates',
    artifactSha256: expectedDigest,
    provenance: result.provenance,
    coverage: { requested: requested.length, extracted: extracted.length },
    total,
    nextOffset: offset + limit < total ? offset + limit : null,
    findings: result.findings.slice(offset, offset + limit),
  };
}
