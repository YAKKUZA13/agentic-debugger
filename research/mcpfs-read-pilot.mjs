import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { semanticHash } from '../packages/server/src/evidence/index.mjs';

const [bin, store, mountedReport, fixture = join(store ?? '.', 'linux-review-summary.json')] = process.argv.slice(2);
assert(bin && store && mountedReport, 'Usage: node mcpfs-read-pilot.mjs <CLI> <store> <mounted-report> [report-receipt]');
const { runId, reportId, report } = JSON.parse(await readFile(fixture, 'utf8'));
assert.match(runId, /^run-[a-f0-9-]{36}$/);
assert.match(reportId, /^report-[a-f0-9]{64}$/);
assert.match(report.semanticHash, /^[a-f0-9]{64}$/);
const uri = `debug://runs/${runId}/report`;
const client = new Client({ name: 'local-report-read-pilot', version: '1.0.0' });
const transport = new StdioClientTransport({
  command: bin, args: ['--offline', '--read-only', '--store-dir', store], stderr: 'inherit',
});

const readers = {
  stdio: async () => (await client.readResource({ uri })).contents[0].text,
  fuse: () => readFile(mountedReport, 'utf8'),
  file: () => readFile(join(store, 'runs', runId, 'reports', `${reportId}.json`), 'utf8'),
};
const methods = Object.keys(readers);
const attempts = Object.fromEntries(methods.map(method => [method, []]));
const warmups = 2;
const repetitions = 10;

try {
  await client.connect(transport);
  for (let iteration = -warmups; iteration < repetitions; iteration++) {
    for (let slot = 0; slot < methods.length; slot++) {
      const method = methods[(iteration + warmups + slot) % methods.length];
      const begin = performance.now();
      const result = await readers[method]();
      const elapsedMs = performance.now() - begin;
      const { semanticHash: digest, ...body } = JSON.parse(result);
      assert.equal(digest, report.semanticHash);
      assert.equal(semanticHash(body), digest);
      if (iteration >= 0) attempts[method].push({ elapsedMs, bytes: Buffer.byteLength(result) });
    }
  }
  const summaries = Object.fromEntries(methods.map(method => {
    const samples = attempts[method];
    const sorted = samples.map(sample => sample.elapsedMs).sort((a, b) => a - b);
    return [method, { medianMs: (sorted[4] + sorted[5]) / 2, bytes: samples[0].bytes, samples }];
  }));
  console.log(JSON.stringify({ repetitions, warmups, data: 'one immutable cached report', reportId, semanticHash: report.semanticHash, summaries }));
} finally {
  await client.close();
}
