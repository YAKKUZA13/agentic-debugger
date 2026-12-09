import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { hashBytes } from '../../packages/server/src/evidence/index.mjs';
import { importFindings } from './import-findings.mjs';

const oracle = JSON.parse(await readFile(new URL('../AD-36/oracle.json', import.meta.url)));
const extracted = [...new Set(oracle.expected.map(row => row.file))];
const fakeDigest = hashBytes('synthetic provenance for import testing');
const fixture = {
  schemaVersion: 1,
  provenance: {
    engine: 'codeql', cliVersion: 'fixture', queryVersion: 'fixture', packSha256: fakeDigest,
    revision: 'fixture', sourceManifestSha256: fakeDigest,
  },
  coverage: { requested: [...extracted, 'unextracted.ts'], extracted },
  findings: oracle.expected.map(({ rule, file, line }) => ({
    queryId: 'ad36/' + rule,
    location: { file, start: { line, column: 1 }, end: { line, column: 2 } },
    related: [],
  })),
};

async function input(t, body = fixture) {
  const dir = await mkdtemp(join(await realpath(tmpdir()), 'ad-ql-import-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'findings.json');
  const bytes = Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
  await writeFile(path, bytes);
  return { path, sha256: hashBytes(bytes) };
}

test('approved import is repeatable, paged, and explicitly reports incomplete extraction', async t => {
  const approval = await input(t);
  const first = await importFindings(approval, { limit: 3 });
  assert.deepEqual(await importFindings(approval, { limit: 3 }), first);
  assert.equal(first.kind, 'static-candidates');
  assert.equal(first.artifactSha256, approval.sha256);
  assert.deepEqual(first.provenance, fixture.provenance);
  assert.deepEqual(first.coverage, { requested: 4, extracted: 3 });
  assert.equal(first.total, 7);
  assert.equal(first.nextOffset, 3);
  const last = await importFindings(approval, { offset: first.nextOffset });
  assert.deepEqual([...first.findings, ...last.findings], fixture.findings);
  assert.equal(last.nextOffset, null);
});

test('missing approval, changed content, and symbolic link inputs are refused', async t => {
  const approval = await input(t);
  await assert.rejects(importFindings(undefined));
  await assert.rejects(importFindings({ ...approval, path: 'findings.json' }));
  await writeFile(approval.path, '{}');
  await assert.rejects(importFindings(approval), /digest/);
  if (process.platform !== 'win32') {
    const link = approval.path + '.link';
    await symlink(approval.path, link);
    await assert.rejects(importFindings({ path: link, sha256: hashBytes('{}') }), /import bounds/);
  }
});

test('invalid output, unknown queries and locations outside extraction yield no candidates', async t => {
  const cases = [
    [Buffer.from('{'), /Invalid sanitized/],
    [Buffer.from([0xff]), /Invalid sanitized/],
  ];
  for (const [field, value] of [
    ['queryId', 'arbitrary.ql'], ['message', 'raw output'], ['related', [{ ...fixture.findings[0].location, file: '../outside.ts' }]],
  ]) {
    const body = structuredClone(fixture);
    body.findings[0][field] = value;
    cases.push([body, /Invalid sanitized/]);
  }
  const body = structuredClone(fixture);
  body.findings[0].location.file = 'unextracted.ts';
  cases.push([body, /declared source coverage/]);
  for (const [invalid, error] of cases) {
    await assert.rejects(importFindings(await input(t, invalid)), error);
  }
});

test('abort and byte, row and page quotas prevent returning partial candidates', async t => {
  const approval = await input(t);
  await assert.rejects(importFindings(approval, { signal: AbortSignal.abort() }), { name: 'AbortError' });
  await assert.rejects(importFindings(approval, { limit: 101 }));
  const oversized = await input(t, Buffer.alloc(1024 * 1024 + 1));
  await assert.rejects(importFindings(oversized), /import bounds/);
  const rows = await input(t, { ...fixture, findings: Array(2001).fill(fixture.findings[0]) });
  await assert.rejects(importFindings(rows), /Invalid sanitized/);
});
