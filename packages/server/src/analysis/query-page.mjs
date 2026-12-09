import { evidenceError } from '../evidence/index.mjs';

export function pageEvidenceRows({ queryId, sourceVersion, coverage, coverageStatus, header = {}, rows, scope, cursor, limit }) {
  let offset = 0;
  if (cursor) {
    const payload = Buffer.from(cursor, 'base64url').toString('utf8');
    const [bound, encodedOffset, extra] = payload.split(':');
    offset = Number(encodedOffset);
    if (bound !== scope || extra !== undefined || !/^\d+$/.test(encodedOffset) ||
        !Number.isSafeInteger(offset) || offset < 1 || offset >= rows.length ||
        cursor !== Buffer.from(scope + ':' + offset).toString('base64url')) {
      throw evidenceError('INVALID_ARGUMENT', 'Cursor does not belong to this immutable query');
    }
  }
  const page = [];
  let budget = 28 * 1024 - Buffer.byteLength(JSON.stringify(coverage.slice(0, 12))) -
    Buffer.byteLength(JSON.stringify(header)) - 512;
  for (let row of rows.slice(offset, offset + limit)) {
    let bytes = Buffer.byteLength(JSON.stringify(row), 'utf8') + 1;
    if (bytes > budget && !page.length && row.id && row.sourceId && row.context) {
      row = { id: row.id, kind: row.kind, sourceId: row.sourceId, context: row.context,
        scopeRef: { observationId: row.id }, detailTruncated: true, reason: 'Observation exceeds the response byte budget' };
      bytes = Buffer.byteLength(JSON.stringify(row), 'utf8') + 1;
    }
    if (bytes > budget) break;
    budget -= bytes;
    page.push(row);
  }
  if (rows.length > offset && !page.length) throw evidenceError('LIMIT_EXCEEDED', 'An evidence row exceeds the query byte limit');
  const next = offset + page.length;
  const truncated = next < rows.length;
  return {
    queryId, sourceVersion, coverage: coverage.slice(0, 12), coverageStatus, ...header,
    ...(coverage.length > 12 ? { coverageTruncated: true } : {}),
    rows: page, estimatedCount: rows.length, truncated,
    ...(truncated ? {
      nextCursor: Buffer.from(`${scope}:${next}`).toString('base64url'),
      truncationReason: page.length < limit ? 'response-byte-limit' : 'page-size-limit',
    } : {}),
  };
}
