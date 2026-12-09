import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { resolveOriginalLocation } from '../src/evidence/source-maps.mjs';

async function workspace(t) {
  const root = await mkdtemp(join(tmpdir(), 'debugger-source-map-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'assets'));
  await mkdir(join(root, 'src'));
  await writeFile(join(root, 'src', 'main.ts'), 'export const present = true;');
  return root;
}

const generated = {
  generatedPath: 'assets/main.js',
  generatedLine: 1,
  generatedColumn: 0,
};
const fixture = {
  version: 3, file: 'main.js', sources: ['../src/main.ts'], names: [], mappings: 'AAIE;EACC',
};

test('flat v3 map resolves a checked local file with one-based lines and zero-based columns', async t => {
  const root = await workspace(t);
  const mapPath = join(root, 'assets', 'main.js.map');
  await writeFile(mapPath, JSON.stringify(fixture));
  const resolved = await resolveOriginalLocation(root, generated);
  assert.equal(resolved.status, 'mapped');
  assert.deepEqual(resolved.generated, { line: 1, column: 0 });
  assert.deepEqual(resolved.original, { source: 'src/main.ts', line: 5, column: 2 });
  assert.match(resolved.mapSha256, /^[a-f0-9]{64}$/);
  const second = await resolveOriginalLocation(root, { ...generated, generatedLine: 2, generatedColumn: 2 });
  assert.deepEqual(second.original, { source: 'src/main.ts', line: 6, column: 3 });
  assert.equal((await resolveOriginalLocation(root, { ...generated, generatedLine: 2, generatedColumn: 1 })).status, 'unavailable');
  assert.equal((await resolveOriginalLocation(root, { ...generated, generatedLine: 0 })).status, 'unavailable');
});

test('local source mapper preserves generated positions when source maps are unsupported or inaccessible', async t => {
  const root = await workspace(t);
  const mapPath = join(root, 'assets', 'main.js.map');
  const missing = await resolveOriginalLocation(root, generated);
  assert.equal(missing.status, 'unavailable');
  assert.deepEqual(missing.generated, { line: 1, column: 0 });
  for (const map of [
    { ...fixture, version: 2 },
    { ...fixture, file: 'other.js' },
    { ...fixture, sources: ['https://example.test/main.ts'] },
    { ...fixture, sources: ['../../outside.ts'] },
    { ...fixture, sections: [] },
    { ...fixture, sourcesContent: ['x'.repeat(1024 * 1024)] },
  ]) {
    await writeFile(mapPath, JSON.stringify(map));
    assert.equal((await resolveOriginalLocation(root, generated)).status, 'unavailable');
  }
  const anotherDirectory = join(root, 'other');
  await mkdir(anotherDirectory);
  await writeFile(join(anotherDirectory, 'main.js.map'), JSON.stringify(fixture));
  await symlink(anotherDirectory, join(root, 'redirected'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal((await resolveOriginalLocation(root, { ...generated, generatedPath: 'redirected/main.js' })).status, 'unavailable');
});
