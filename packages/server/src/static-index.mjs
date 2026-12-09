import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import { z } from 'zod';
import { evidenceError, semanticHash } from './evidence/index.mjs';

export const staticIndexVersion = 'typescript-performance-v1';
export const staticRules = [
  'allocation-in-loop', 'webgl-sync-readback', 'layout-read-after-write', 'render-loop-allocation',
  'unbounded-cache', 'listener-lifecycle', 'webgl-resource-lifecycle', 'repeated-matrix-computation', 'worker-message-copy',
];
export const maxIndexBytes = 16 * 1024 * 1024;
export const maxSourceBytes = 1024 * 1024;
export const staticSourcePath = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const privatePath = /(?:password|private[-_.]?key|credential|secret|cookie|auth[-_.]?token|api[-_.]?key|\.env)(?:[._/-]|$)/i;
const reservedSegment = /^(?:aux|con|nul|prn|com[0-9]|lpt[0-9])(?:\.|$)/i;
export function staticPath(path) {
  return typeof path === 'string' && path.length <= 255 && !privatePath.test(path) &&
    path.split('/').every(part => /^[\w.-]{1,60}$/.test(part) && !part.endsWith('.') && !reservedSegment.test(part));
}

export async function readBoundedFile(input, limit) {
  const path = resolve(input);
  const expected = await lstat(path);
  if (!expected.isFile() || expected.isSymbolicLink() || expected.nlink !== 1 || expected.size > limit || await realpath(path) !== path) {
    throw evidenceError('UNSAFE_ARTIFACT', 'The static analysis input is outside its file bounds');
  }
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.dev !== expected.dev || stat.ino !== expected.ino || stat.size !== expected.size) {
      throw evidenceError('UNSAFE_ARTIFACT', 'The static analysis input changed while opening');
    }
    const bytes = Buffer.alloc(stat.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== stat.size || (await file.stat()).mtimeMs !== stat.mtimeMs || await realpath(path) !== path) {
      throw evidenceError('UNSAFE_ARTIFACT', 'The static analysis input changed while reading');
    }
    return bytes.subarray(0, offset);
  } finally { await file.close(); }
}

const sha = z.string().regex(/^[a-f0-9]{64}$/);
const position = z.strictObject({ line: z.int().min(1).max(maxSourceBytes), column: z.int().min(1).max(maxSourceBytes + 1) });
const span = z.strictObject({ start: position, end: position });
const indexFile = z.strictObject({
  file: z.string().refine(path => staticPath(path) && staticSourcePath.test(path)),
  sha256: sha,
  mapSha256: sha.optional(),
  functions: z.array(span).max(10_000),
  findings: z.array(z.strictObject({ rule: z.enum(staticRules), location: span, functionIndex: z.int().min(0).optional() })).max(10_000),
});

export const staticIdentity = z.strictObject({
  revision: z.string().regex(/^[\w][\w.:-]{0,127}$/),
  webRoot: z.string().refine(staticPath).optional(),
  origin: z.string().refine(value => {
    try { const url = new URL(value); return ['http:', 'https:'].includes(url.protocol) && url.origin === value; }
    catch { return false; }
  }),
});

const indexSchema = staticIdentity.extend({
  schemaVersion: z.literal(1),
  analyzerVersion: z.literal(staticIndexVersion),
  sourceManifestHash: sha,
  indexHash: sha,
  skipped: z.strictObject({ oversized: z.int().min(0), syntaxErrors: z.int().min(0), invalidEncoding: z.int().min(0) }),
  files: z.array(indexFile).max(5000),
});

export function comparePosition(a, b) { return a.line - b.line || a.column - b.column; }

export function containsPosition(span, point) {
  return comparePosition(span.start, point) <= 0 && comparePosition(point, span.end) < 0;
}

export function sourceManifestHash(files) {
  return semanticHash(files.map(({ file, sha256, mapSha256 }) => [file, sha256, mapSha256 ?? null]));
}

export async function loadStaticIndex(path) {
  let index;
  try { index = indexSchema.parse(JSON.parse(await readBoundedFile(path, maxIndexBytes))); }
  catch { throw evidenceError('UNSAFE_ARTIFACT', 'The configured static performance index is missing or invalid'); }
  const { indexHash, ...body } = index;
  const badSpan = item => comparePosition(item.start, item.end) >= 0;
  if (indexHash !== semanticHash(body) || index.sourceManifestHash !== sourceManifestHash(index.files) ||
      index.files.some((entry, i) => (i > 0 && index.files[i - 1].file >= entry.file) || entry.functions.some(badSpan) ||
        entry.findings.some(({ location, functionIndex }) => badSpan(location) || (functionIndex !== undefined &&
          (!entry.functions[functionIndex] || !containsPosition(entry.functions[functionIndex], location.start) ||
            comparePosition(entry.functions[functionIndex].end, location.end) < 0))))) {
    throw evidenceError('UNSAFE_ARTIFACT', 'The configured static performance index failed integrity checks');
  }
  return index;
}

export function owningFunction(entry, position) {
  let match;
  for (const [index, span] of entry.functions.entries()) {
    if (!containsPosition(span, position)) continue;
    if (!match || comparePosition(span.start, match.span.start) >= 0 && comparePosition(span.end, match.span.end) <= 0) {
      if (match && comparePosition(span.start, match.span.start) === 0 && comparePosition(span.end, match.span.end) === 0) return undefined;
      match = { index, span };
    } else if (comparePosition(span.start, match.span.start) > 0 || comparePosition(span.end, match.span.end) < 0) {
      return undefined;
    }
  }
  return match;
}
