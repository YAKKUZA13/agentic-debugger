import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

const [attemptDirectory, outputDirectory] = process.argv.slice(2);
assert(attemptDirectory && outputDirectory, 'Usage: node research/AD-24/export-evidence.mjs <private-run-directory> <output-directory>');
const root = resolve(attemptDirectory);
const output = resolve(outputDirectory);
await mkdir(output, { recursive: true });
const result = JSON.parse(await readFile(join(root, 'result.json'), 'utf8'));
assert(['win32', 'linux', 'darwin'].includes(result.environment.os));
assert(['x64', 'arm64'].includes(result.environment.arch));
const platform = result.environment.os === 'win32' ? 'win' : result.environment.os;
const suffix = `${platform}-${result.environment.arch}`;
const fixtureHashes = {};
for (const [arm, ref] of Object.entries(result.fixtureRunIds)) {
  assert(['baseline', 'current'].includes(arm) && /^run-[a-f0-9-]{36}$/.test(ref));
  const file = join('runs', ref, 'normalized.json');
  const hashes = [];
  for (const store of ['fixture-store', 'control', 'candidate']) {
    hashes.push(createHash('sha256').update(await readFile(join(root, store, file))).digest('hex'));
  }
  assert.equal(new Set(hashes).size, 1, `Fixture bytes differ for ${arm}`);
  fixtureHashes[arm] = { runId: ref, normalizedSha256: hashes[0], copiesChecked: hashes.length };
}
const usageRecords = [];
for (const directory of (await readdir(root)).filter(name => /^model-\d-[\w-]+$/.test(name)).sort()) {
  const slot = Number(directory.split('-')[1]);
  const attempt = result.models.find(row => row.slot === slot);
  if (!attempt?.rawSha256) continue;
  const events = (await readFile(join(root, directory, 'stdout.ndjson'), 'utf8')).split(/\r?\n/).flatMap(line => {
    try { return [JSON.parse(line)]; } catch { return []; }
  });
  for (const event of events.filter(item => item?.type === 'turn.completed')) {
    const fields = ['input_tokens', 'output_tokens', 'cached_input_tokens', 'cache_write_input_tokens', 'reasoning_output_tokens'];
    const usage = Object.fromEntries(fields.filter(key => Number.isSafeInteger(event.usage?.[key])).map(key => [key, event.usage[key]]));
    usageRecords.push(JSON.stringify({ type: event.type, arm: attempt.arm, usage }));
  }
}
await writeFile(join(output, `fixture-sha256-${suffix}.json`), JSON.stringify(fixtureHashes, null, 2) + '\n');
await writeFile(join(output, `host-usage-${suffix}.ndjson`), usageRecords.length ? usageRecords.join('\n') + '\n' : '');
