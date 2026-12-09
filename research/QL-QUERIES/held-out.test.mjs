import assert from 'node:assert/strict';
import { readFile, realpath } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { buildStaticIndex } from '../../packages/server/src/build-static-index.mjs';

const directory = new URL('./held-out/', import.meta.url);
const oracle = JSON.parse(await readFile(new URL('./oracle.json', import.meta.url)));

function score(positives, unknowns, observed) {
  const tp = positives.filter(line => observed.includes(line)).length;
  const fp = observed.filter(line => !positives.includes(line) && !unknowns.includes(line)).length;
  const fn = positives.length - tp;
  return { tp, fp, fn, precision: tp / (tp + fp), recall: tp / positives.length };
}

test('AD-37 held-out performance candidates and lexical comparison', async t => {
  const index = await buildStaticIndex(await realpath(fileURLToPath(directory)), {
    revision: 'ql-queries-held-out-v1',
    origin: 'http://127.0.0.1:8080',
  });
  assert.deepEqual(index.skipped, { oversized: 0, syntaxErrors: 1, invalidEncoding: 0 });
  assert.deepEqual(index.files.map(file => file.file), ['canvas.ts', 'frame.js', 'incomplete.ts', 'panel.ts']);
  assert.deepEqual(index.files.find(file => file.file === 'incomplete.ts').findings, []);
  t.diagnostic('Coverage: 3 analyzed, 1 syntax error, 1 unsupported Vue SFC');

  const expectedLines = {
    'render-loop-allocation': [3, 4],
    'webgl-sync-readback': [5, 6],
    'layout-read-after-write': [5, 7],
    'listener-lifecycle': [17, 18],
  };

  for (const [rule, control] of Object.entries(oracle)) {
    const positives = Object.keys(control.positive).map(Number);
    const negatives = Object.keys(control.negative).map(Number);
    const unknowns = Object.keys(control.unknown ?? {}).map(Number);
    const observed = index.files.flatMap(file => file.findings
      .filter(finding => finding.rule === rule)
      .map(finding => {
        assert.equal(file.file, control.file, rule);
        return finding.location.start.line;
      }));
    assert.ok(negatives.every(line => !observed.includes(line)), rule);
    const metrics = score(positives, unknowns, observed);
    t.diagnostic(JSON.stringify({ engine: 'typescript', rule, observed, unknowns, ...metrics }));
    assert.deepEqual(observed, expectedLines[rule], rule);

    if (rule === 'webgl-sync-readback') {
      const source = await readFile(new URL(control.file, directory), 'utf8');
      const lexical = source.split('\n').flatMap((line, i) => /\.readPixels\s*\(/u.test(line) ? [i + 1] : []);
      assert.deepEqual(lexical, [5, 6, 8, 10, 14]);
      t.diagnostic(JSON.stringify({ engine: 'lexical', rule, observed: lexical, unknowns,
        ...score(positives, unknowns, lexical) }));
    }
  }
});
