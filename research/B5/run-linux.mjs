import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, rmdir, unlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

const root = resolve(import.meta.dirname, '..', '..');
const { values } = parseArgs({ options: {
  source: { type: 'string', default: root }, archive: { type: 'string' }, seccomp: { type: 'string' },
  output: { type: 'string', default: 'artifacts/B5-linux' }, 'handshake-only': { type: 'boolean' },
} });
assert(values.archive && values.seccomp, 'Use --archive with the candidate tarball and --seccomp with the pinned Playwright profile');
const image = 'mcr.microsoft.com/playwright@sha256:2f05f8a734509a7b3f26a912639488ee08f58a7b292d14d62271bcff9038768f';
const profileSha256 = 'cc3e61cabda6bbc1e53e54d27ba4d55a9d3be829b6dd1a596f4a7b31b1cc7849';
const perfettoSha256 = '2434129a3af4dc9e2034a476f7b76447b490975213e301769310d3bd0d5d6458';
const digest = value => createHash('sha256').update(value).digest('hex');
const seccomp = resolve(values.seccomp);
const archive = resolve(values.archive);
assert.equal(digest(await readFile(seccomp)), profileSha256);
const archiveSha256 = digest(await readFile(archive));
const source = resolve(values.source);
assert.equal(execFileSync('git', ['status', '--porcelain'], { cwd: source, encoding: 'utf8' }).trim(), '', 'Use a clean source revision');
const revision = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: source, encoding: 'utf8' }).trim();
const directory = resolve(values.output);
await mkdir(directory, { recursive: true });
const destination = await mkdtemp(join(directory, 'run-'));
const inputs = await mkdtemp(join(destination, 'inputs-'));
const sourceTar = join(inputs, 'source.tar');
const packageTar = join(inputs, 'candidate.tgz');
let container;
const runner = `set -eu
export PATH=/home/pwuser/ad03-toolchain/node_modules/.bin:$PATH
test "$(node --version)" = 'v24.23.0'
test "$(npm --version)" = '11.6.2'
printf '%s  %s\n' "$AD_PERFETTO_SHA" /home/pwuser/ad03-toolchain/trace_processor_shell | sha256sum --check
mkdir -p /tmp/b5-source /tmp/b5-results
tar -xf /input/source.tar -C /tmp/b5-source
cd /tmp/b5-source
npm run verify:b5 -- --offline --revision "$AD_SOURCE_REVISION" --archive /input/candidate.tgz \
  --archive-sha256 "$AD_ARCHIVE_SHA" --output /tmp/b5-results \
  --chrome /ms-playwright/chromium-1248/chrome-linux64/chrome \
  --perfetto /home/pwuser/ad03-toolchain/trace_processor_shell $AD_B5_MODE`;

try {
  execFileSync('git', ['archive', '--format=tar', `--output=${sourceTar}`, revision], { cwd: source });
  await copyFile(archive, packageTar);
  container = execFileSync('docker', ['create', '--network', 'none', '--user', 'pwuser', '--shm-size', '1g',
    '--security-opt', `seccomp=${seccomp}`, '--mount', `type=bind,source=${inputs},target=/input,readonly`,
    '--mount', 'type=volume,source=ad03-linux-cache,target=/home/pwuser', '--env', `AD_SOURCE_REVISION=${revision}`,
    '--env', `AD_ARCHIVE_SHA=${archiveSha256}`, '--env', `AD_PERFETTO_SHA=${perfettoSha256}`,
    '--env', `AD_B5_MODE=${values['handshake-only'] ? '--handshake-only' : ''}`, image, 'bash', '-c', runner],
  { encoding: 'utf8', windowsHide: true, timeout: 20000 }).trim();
  assert.match(container, /^[0-9a-f]{64}$/);
  const completed = spawnSync('docker', ['start', '-a', container], { encoding: 'utf8', windowsHide: true,
    timeout: 360000, maxBuffer: 2 * 1024 * 1024 });
  const copy = spawnSync('docker', ['cp', `${container}:/tmp/b5-results/.`, destination], {
    encoding: 'utf8', windowsHide: true, timeout: 15000,
  });
  await writeFile(join(destination, 'container.log'), `${completed.stdout ?? ''}\n${completed.stderr ?? ''}\n${copy.stderr ?? ''}`);
  await writeFile(join(destination, 'container-result.json'), `${JSON.stringify({ image, profileSha256, perfettoSha256,
    sourceRevision: revision, archiveSha256, network: 'none', user: 'pwuser', exitCode: completed.status,
    processError: completed.error?.code ?? null, copiedResults: copy.status === 0 }, null, 2)}\n`);
  assert.ifError(completed.error);
  assert.equal(completed.status, 0, 'Linux container validation failed. See container.log');
  assert.equal(copy.status, 0, 'Could not copy checks from the Linux verification container');
} finally {
  if (/^[0-9a-f]{64}$/.test(container ?? '')) spawnSync('docker', ['rm', '-f', container], { windowsHide: true, timeout: 15000 });
  for (const file of [sourceTar, packageTar]) await unlink(file).catch(error => { if (error.code !== 'ENOENT') throw error; });
  await rmdir(inputs);
  console.log(destination);
}
