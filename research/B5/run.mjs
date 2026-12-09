import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { arch, platform, release } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

const npm = process.env.npm_execpath;
assert(npm, 'Run with npm run verify:b5');
const root = resolve(import.meta.dirname, '..', '..');
const { values } = parseArgs({ options: {
  archive: { type: 'string' }, 'archive-sha256': { type: 'string' }, revision: { type: 'string' },
  chrome: { type: 'string' }, perfetto: { type: 'string' }, output: { type: 'string', default: 'artifacts/B5' },
  offline: { type: 'boolean' }, 'handshake-only': { type: 'boolean' },
} });
const workspace = '@yakkuza13/agentic-debugger';
const chrome = values.chrome ?? process.env.AGENTIC_DEBUGGER_CHROME;
const perfetto = values.perfetto ?? process.env.AGENTIC_DEBUGGER_PERFETTO;
const archiveInput = values.archive ?? process.env.AGENTIC_DEBUGGER_ARCHIVE;
assert(values['handshake-only'] || chrome && perfetto, 'Live verification requires --chrome and --perfetto');
const output = resolve(values.output);
await mkdir(output, { recursive: true });
const directory = await mkdtemp(join(output, 'run-'));
const hash = input => createHash('sha256').update(input).digest('hex');
const revision = values.revision ?? execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
assert(/^[a-f0-9]{40}$/.test(revision), 'Supply a complete commit ID for archived source');
const sourceDirty = values.revision ? null : Boolean(execFileSync('git', ['status', '--porcelain'], { cwd: root, encoding: 'utf8' }).trim());
const product = JSON.parse(await readFile(join(root, 'packages/server/package.json'), 'utf8'));
const artifactDirectory = join(root, 'artifacts/mcp-consumer');
const result = { schemaVersion: 1, revision, sourceDirty, version: product.version, env: {
  os: platform(), arch: arch(), osRelease: release(), node: process.version,
}, mode: values['handshake-only'] ? 'handshake-only' : 'packed-live', stages: [] };

async function save() {
  await writeFile(join(directory, 'result.json'), JSON.stringify(result, null, 2) + '\n');
}

function routineLatency(samples) {
  assert(samples.every(sample => Number.isFinite(sample) && sample >= 0), 'Invalid routine latency sample');
  const sorted = samples.toSorted((first, second) => first - second);
  const p95Index = Math.ceil(sorted.length * 0.95) - 1;
  return { samplesMs: samples, p95Ms: sorted[p95Index] ?? null };
}

async function stage(name, args, extraVars = {}) {
  const start = performance.now();
  const child = spawnSync(process.execPath, args, { cwd: root, encoding: 'utf8', windowsHide: true,
    timeout: 240000, maxBuffer: 2 * 1024 * 1024, env: { ...process.env, ...extraVars } });
  const log = `${child.stdout ?? ''}\n${child.stderr ?? ''}`;
  await writeFile(join(directory, `${name}.log`), log);
  result.stages.push({ name, status: child.status === 0 && !child.error ? 'PASS' : 'FAIL', exitCode: child.status,
    processError: child.error?.code ?? null, durationMs: performance.now() - start, logSha256: hash(log) });
  await save();
  assert.ifError(child.error);
  assert.equal(child.status, 0, `${name} failed. See the retained local log.`);
  return child.stdout;
}

try {
  result.env.npm = (await stage('npm-version', [npm, '--version'])).trim();
  await stage('clean-npm-ci', [npm, 'ci', ...(values.offline ? ['--offline'] : [])]);
  const test = await stage('source-tests', [npm, 'test']);
  result.tests = Number(/(?:^|\n)(?:ℹ |# )?tests\s+(\d+)/u.exec(test)?.[1]) || null;

  let archive = archiveInput && resolve(archiveInput);
  if (!archive) {
    const [packed] = JSON.parse(await stage('pack', [npm, 'pack', '--workspace', workspace, '--json', '--pack-destination', directory]));
    archive = join(directory, packed.filename);
  }
  const bytes = await readFile(archive);
  result.archive = { name: basename(archive), sha256: hash(bytes), bytes: bytes.length,
    origin: archiveInput ? 'supplied candidate' : 'built during this verification' };
  if (values['archive-sha256']) assert.equal(result.archive.sha256, values['archive-sha256']);
  try {
    await stage('independent-packed-consumer', [npm, 'run', 'verify:mcp', ...(values['handshake-only'] ? ['--', '--handshake-only'] : [])], {
      AGENTIC_DEBUGGER_ARCHIVE: archive, ...(chrome && { AGENTIC_DEBUGGER_CHROME: resolve(chrome) }),
      ...(perfetto && { AGENTIC_DEBUGGER_PERFETTO: resolve(perfetto) }),
    });
    const summaryName = values['handshake-only'] ? 'summary-handshake.json' : 'summary.json';
    const summaryBytes = await readFile(join(artifactDirectory, summaryName));
    const summary = JSON.parse(summaryBytes.toString('utf8'));
    assert.equal(summary.archive.sha256, result.archive.sha256);
    assert.equal(summary.doctor.version, product.version);
    result.archive.integrity = summary.archive.integrity;
    result.consumer = { version: summary.doctor.version, cases: Object.keys(summary.cases).sort(),
      environment: summary.doctor.backends, portability: summary.packaging ?? null,
      privacyCanaries: summary.privacyCanaries ?? null, summarySha256: hash(summaryBytes),
      maxToolResultBytes: summary.measurements.maxToolResultBytes,
      acceptance: routineLatency(summary.measurements.acceptanceMs),
      idleStatus: routineLatency(summary.measurements.idleStatusMs),
      captureStatus: routineLatency(summary.measurements.captureStatusMs) };
    if (summary.cases.C12) {
      const { comparison, verification } = summary.cases.C12;
      result.consumer.C12 = { metric: comparison.metrics['network.duration.max'],
        verdict: verification.status, criteria: verification.results };
    }
  } catch (error) {
    result.consumerError = { name: error.name, code: error.code ?? null };
  }
  if (!values['handshake-only']) {
    const probe = join(root, 'packages/server/scripts/browser-perfetto-probe.mjs');
    result.sourceProbes = [];
    for (const variant of ['queued', 'layout-forced', 'layout-control']) {
      try {
        const output = await stage(`source-${variant}`, [probe, resolve(chrome), resolve(perfetto), join(directory, 'source-probes'), variant]);
        const summary = JSON.parse(output.trim());
        const probeResult = JSON.parse(await readFile(summary.result, 'utf8'));
        assert.equal(probeResult.variant, variant);
        result.sourceProbes.push({ variant, status: 'PASS', browserVersion: probeResult.browser.browserVersion,
          perfettoVersion: probeResult.perfetto, trace: summary.trace, findings: summary.findings,
          adapterWallMs: summary.adapterWallMs });
      } catch (error) {
        result.sourceProbes.push({ variant, status: 'FAIL', error: error.name });
      }
    }
    if (platform() === 'win32') {
      try {
        await stage('legacy-sdk-consumer', [npm, 'run', 'verify:consumer'], { AGENTIC_DEBUGGER_CHROME: resolve(chrome) });
      } catch { /* The stage result retains the failure. */ }
    }
  }
  result.status = result.consumerError || [...result.stages, ...(result.sourceProbes ?? [])].some(item => item.status !== 'PASS') ? 'FAIL' : 'PASS';
  if (result.status === 'FAIL') process.exitCode = 1;
} catch (error) {
  result.status = 'FAIL';
  result.error = { name: error.name, code: error.code ?? null };
  process.exitCode = 1;
} finally {
  await save();
  console.log(join(directory, 'result.json'));
}
