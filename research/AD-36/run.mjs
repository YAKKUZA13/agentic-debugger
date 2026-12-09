import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { arch, cpus, platform, release, tmpdir, totalmem } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';

const [codeqlPath, requestedRevision = 'HEAD'] = process.argv.slice(2);
assert.ok(codeqlPath, 'Usage: node research/AD-36/run.mjs <codeql-executable> [commit]');
const codeql = resolve(codeqlPath);
const here = import.meta.dirname;
const repo = resolve(here, '..', '..');
const resultRoot = join(repo, 'artifacts', 'AD-36');
mkdirSync(resultRoot, { recursive: true });
const output = mkdtempSync(join(resultRoot, 'run-'));
const fixtures = join(here, 'fixtures');
const pack = join(here, 'codeql');
const extensions = /\.[cm]?[jt]sx?$/u;
const engines = ['codeql', 'eslint', 'typescript'];
const freshCount = 3;
const repeatCount = 5;
const evaluator = ['--threads=4', '--ram=6144'];

function run(program, args, label) {
  const start = performance.now();
  const child = spawnSync(program, args, { cwd: repo, encoding: 'utf8', windowsHide: true,
    timeout: 180_000, maxBuffer: 16 * 1024 * 1024 });
  const wallMs = performance.now() - start;
  if (label) writeFileSync(join(output, `${label}.log`), child.stderr ?? '');
  if (child.error || child.status !== 0) {
    throw new Error(`${label ?? program} failed (${child.error?.code ?? child.status}): ${(child.stderr ?? '').slice(-1200)}`);
  }
  return { wallMs, stdout: child.stdout };
}

function bytesIn(directory) {
  return readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile()).reduce((bytes, entry) => bytes + statSync(join(entry.parentPath, entry.name)).size, 0);
}

function hash(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

const revision = run('git', ['rev-parse', '--verify', `${requestedRevision}^{commit}`]).stdout.trim();
const sourceNames = run('git', ['ls-tree', '-r', '-z', '--name-only', revision]).stdout.split('\0')
  .filter(name => extensions.test(name)).sort();
assert.ok(sourceNames.length > 0);
const archive = join(output, 'source.tar');
run('git', ['archive', '--format=tar', `--output=${archive}`, revision, '--', ...sourceNames]);
const tempRoot = realpathSync(tmpdir());
const sourceRoot = mkdtempSync(join(tempRoot, 'agentic-ad36-source-'));

function removeSourceSnapshot() {
  const actual = realpathSync(sourceRoot);
  assert.equal(actual, sourceRoot);
  assert.equal(dirname(actual), tempRoot);
  assert.match(basename(actual), /^agentic-ad36-source-[A-Za-z0-9]+$/);
  rmSync(actual, { recursive: true });
}

function createDatabase(directory, label) {
  const db = join(output, `${label}.db`);
  const { wallMs } = run(codeql, ['database', 'create', db, '--language=javascript-typescript',
    '--build-mode=none', `--source-root=${directory}`, ...evaluator], `${label}-index`);
  return { db, indexMs: wallMs, indexBytes: bytesIn(db) };
}

function analyzeDatabase(db, label) {
  const file = `${label}.sarif`;
  const path = join(output, file);
  const { wallMs } = run(codeql, ['database', 'analyze', db, `path:${pack}`, '--no-download', '--rerun',
    '--format=sarifv2.1.0', `--output=${path}`, ...evaluator], label);
  const { runs } = JSON.parse(readFileSync(path, 'utf8'));
  const findings = runs.flatMap(result => result.results.map(row => {
    const { artifactLocation, region } = row.locations[0].physicalLocation;
    return { rule: row.ruleId.slice('ad36/'.length), file: decodeURIComponent(artifactLocation.uri),
      line: region.startLine, column: region.startColumn };
  }));
  return { analyzeMs: wallMs, sarif: file, findings };
}

function analyzeJs(engine, directory, label, repeats = 1) {
  const { wallMs, stdout } = run(process.execPath, [join(here, 'analyze-js.mjs'), engine, directory, String(repeats)], label);
  return { wallMs, ...JSON.parse(stdout) };
}

const result = {
  schemaVersion: 1, revision,
  environment: { node: process.version, os: platform(), release: release(), arch: arch(), cpu: cpus()[0]?.model,
    memoryBytes: totalmem(), codeql: JSON.parse(run(codeql, ['version', '--format=json']).stdout).version },
  oracleSha256: hash(readFileSync(join(here, 'oracle.json'))),
  protocol: { freshCount, repeatCount, evaluationArgs: evaluator },
  fixtures: {}, fresh: [], repeated: {},
};
const resultPath = join(output, 'result.json');
function save() { writeFileSync(resultPath, `${JSON.stringify(result, null, 2)}\n`); }
const fingerprint = findings => findings.map(({ rule, file, line, column }) => `${rule}|${file}|${line}|${column}`).sort();
const lineKey = ({ rule, file, line }) => `${rule}|${file}|${line}`;

try {
  run('tar', ['-xf', archive, '-C', sourceRoot]);
  const fileManifest = sourceNames.map(file => {
    const bytes = readFileSync(join(sourceRoot, file));
    return { file, bytes: bytes.length, sha256: hash(bytes) };
  });
  result.corpus = { files: fileManifest.length, bytes: fileManifest.reduce((total, file) => total + file.bytes, 0),
    manifestSha256: hash(JSON.stringify(fileManifest)) };
  const { expected, negativeControls, outOfScopeControls } = JSON.parse(readFileSync(join(here, 'oracle.json'), 'utf8'));
  const fixtureDb = createDatabase(fixtures, 'fixture-codeql');
  result.fixtures.codeql = analyzeDatabase(fixtureDb.db, 'fixture-codeql').findings;
  for (const engine of engines.slice(1)) {
    const scan = analyzeJs(engine, fixtures, `fixture-${engine}`);
    result.environment[engine] = scan.version;
    result.fixtures[engine] = scan.samples[0].findings;
  }
  for (const findings of Object.values(result.fixtures)) {
    assert.deepEqual(findings.map(lineKey).sort(), expected.map(lineKey).sort());
    assert.deepEqual(fingerprint(findings), fingerprint(result.fixtures.codeql));
  }
  result.fixtureChecks = { expected: expected.length, negativeControls: negativeControls.length, outOfScopeControls: outOfScopeControls.length };
  save();

  let latestDb;
  for (let trial = 0; trial < freshCount; trial++) {
    for (let slot = 0; slot < engines.length; slot++) {
      const engine = engines[(trial + slot) % engines.length];
      const label = `fresh-${trial + 1}-${engine}`;
      try {
        if (engine === 'codeql') {
          const { db, indexMs, indexBytes } = createDatabase(sourceRoot, label);
          const scan = analyzeDatabase(db, label);
          latestDb = db;
          result.fresh.push({ trial, engine, status: 'succeeded', indexMs, indexBytes, ...scan, wallMs: indexMs + scan.analyzeMs });
        } else {
          const scan = analyzeJs(engine, sourceRoot, label);
          assert.equal(scan.files, sourceNames.length);
          result.fresh.push({ trial, engine, status: 'succeeded', ...scan, engine });
        }
      } catch (error) {
        result.fresh.push({ trial, engine, status: 'failed', error: error.message });
      }
      save();
    }
  }

  const repeatedCodeql = [];
  if (latestDb) {
    for (let trial = 0; trial < repeatCount; trial++) {
      try { repeatedCodeql.push({ status: 'succeeded', ...analyzeDatabase(latestDb, `repeat-${trial + 1}-codeql`) }); }
      catch (error) { repeatedCodeql.push({ status: 'failed', error: error.message }); }
    }
  }
  result.repeated.codeql = { status: latestDb ? 'ran' : 'missing-database', samples: repeatedCodeql };
  for (const engine of engines.slice(1)) {
    try { result.repeated[engine] = { status: 'ran', ...analyzeJs(engine, sourceRoot, `repeat-${engine}`, repeatCount) }; }
    catch (error) { result.repeated[engine] = { status: 'failed', error: error.message }; }
  }

  const fresh = result.fresh.filter(trial => trial.status === 'succeeded');
  const signatures = fresh.map(trial => fingerprint(trial.findings ?? trial.samples[0].findings));
  const repeated = Object.values(result.repeated).flatMap(engine => (engine.samples ?? [])
    .filter(sample => sample.status !== 'failed').map(sample => fingerprint(sample.findings)));
  result.repositoryAgreement = [...signatures, ...repeated].every(signature => JSON.stringify(signature) === JSON.stringify(signatures[0]));
  if (fresh.length !== engines.length * freshCount || repeated.length !== engines.length * repeatCount || !result.repositoryAgreement) process.exitCode = 1;
} catch (error) {
  result.failure = error.message;
  process.exitCode = 1;
} finally {
  try { removeSourceSnapshot(); }
  finally {
    save();
    console.log(JSON.stringify({ result: relative(repo, resultPath), files: result.corpus?.files, agreement: result.repositoryAgreement,
      succeeded: result.fresh.filter(trial => trial.status === 'succeeded').length, failure: result.failure }));
  }
}
