import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { ownedEnvironment } from '../../packages/server/src/browser.mjs';

const [file, store, output] = process.argv.slice(2);
assert(file && store && output, 'Usage: node research/AD-16/verify-offline.mjs <formal-json> <private-fixture-store> <output-json>');
const root = resolve(import.meta.dirname, '..', '..');
const raw = await readFile(file);
const baseline = JSON.parse(raw);
const rows = new Map(baseline.rows.map(row => [row.fixtureCase, row]));
const client = new Client({ name: 'agentic-debugger-ad16-offline-verification', version: '1.0.0' });
const transport = new StdioClientTransport({ command: process.execPath, cwd: root, stderr: 'ignore', env: ownedEnvironment(),
  args: [join(root, 'packages/server/dist/cli.mjs'), '--store-dir', resolve(store), '--offline', '--read-only'] });
const result = { schemaVersion: 1, sourceSha256: createHash('sha256').update(raw).digest('hex'), originalChecks: baseline.checks,
  source: 'read-only analysis of captured synthetic browser artifacts', checks: {} };

async function call(args) {
  const reply = await client.callTool({ name: 'debug_memory', arguments: args }, { timeout: 42000 });
  assert(!JSON.stringify(reply).includes('private-heap-sentinel-ad16-73c5'));
  if (reply.isError) throw Object.assign(new Error('Offline memory query failed'), { code: reply.structuredContent?.error?.code });
  return reply.structuredContent;
}
const ref = (fixture, stage) => ({ artifactId: rows.get(fixture).artifact.artifactId, stage });

try {
  await client.connect(transport, { timeout: 7000 });
  result.survivors = await call({ mode: 'survivors', baseline: ref('listener', 'S1'), current: ref('listener', 'S2'), matchClass: 'ListenerPayload' });
  result.checks.sameNamespace = result.survivors.status === 'complete' && result.survivors.observedCount === 8;
  result.crossNamespace = await call({ mode: 'survivors', baseline: ref('listener', 'S1'), current: ref('listener-fixed', 'S2'), matchClass: 'ListenerPayload' });
  result.checks.crossNamespaceRejected = result.crossNamespace.status === 'unavailable' && result.crossNamespace.items.length === 0;
  result.aggregate = await call({ mode: 'compare', baseline: ref('listener', 'S0'), current: ref('listener-fixed', 'S2'), limit: 4 });
  result.checks.aggregateFallback = result.aggregate.comparison === 'aggregate-only';
  for (const [fixture, name] of [['listener-fixed', 'ListenerPayload'], ['closure-fixed', 'ClosurePayload']]) {
    const appeared = rows.get(fixture).comparisons[0]?.items[0];
    const released = await call({ mode: 'compare', baseline: ref(fixture, 'S1'), current: ref(fixture, 'S2'), matchClass: name });
    result[fixture] = { appeared, released };
    result.checks[fixture] = appeared.addedCount === 8 && released.comparison === 'same-namespace' &&
      released.items[0]?.removedCount === 8 && released.items[0]?.addedCount === 0;
  }
  const native = await call({ mode: 'classes', snapshot: ref('detached', 'S2'), matchClass: 'Detached <button>' });
  const selected = native.items.find(row => row.matched);
  assert(selected, 'Native detached node class missing');
  const details = await call({ mode: 'instances', snapshot: ref('detached', 'S2'), classId: selected.id, limit: 20 });
  result.detached = { native, details };
  for (const item of details.items) {
    const ancestry = await call({ mode: 'retainers', snapshot: ref('detached', 'S2'), nodeId: item.id, maxDepth: 12, maxNodes: 48 });
    if (ancestry.node?.detachedness === 2) { result.detached.ancestry = ancestry; break; }
  }
  result.checks.detachedNativeNode = result.detached.ancestry?.node.detachedness === 2 &&
    rows.get('detached').oracle.at(-1)?.detached === 8 && rows.get('detached-fixed').oracle.at(-1)?.detached === 0;
} catch (error) {
  result.error = { name: error.name, code: error.code, message: error.message };
  process.exitCode = 1;
} finally {
  await client.close();
  await writeFile(output, `${JSON.stringify(result, null, 2)}\n`);
  console.log(JSON.stringify({ output, checks: result.checks, error: result.error }));
}
