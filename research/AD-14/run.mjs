import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { ArtifactStore } from '../../packages/server/src/storage/store.mjs';

const root = resolve(import.meta.dirname, '..', '..');

async function openClient(store, readOnly = false) {
  const command = process.execPath;
  const args = [join(root, 'packages', 'server', 'dist', 'cli.mjs'), '--offline', '--store-dir', store];
  if (readOnly) args.push('--read-only');
  const client = new Client({ name: 'research-journal-fixture', version: '1.0.0' });
  const transport = new StdioClientTransport({ command, args, cwd: root, stderr: 'ignore' });
  try { await client.connect(transport, { timeout: 5000 }); }
  catch (error) { await client.close(); throw error; }
  const call = (action) => client.callTool({ name: 'debug_research', arguments: action }, { timeout: 5000 });
  return { client, transport, call };
}

async function createFixtures(directory) {
  const store = await ArtifactStore.open(directory);
  try {
    const scenario = await store.saveScenario({ schemaVersion: 1, name: 'research-journal-evidence-fixture',
      startUrl: 'http://127.0.0.1:4173/', steps: [{ id: 'ready', action: 'waitFor', condition: { kind: 'textVisible', text: 'Ready' } }],
      assertions: [{ id: 'healthy', kind: 'noPageErrors' }] });
    const results = [];
    for (const revision of ['base', 'current']) {
      const { runId } = await store.beginRun({ sessionId: 'session-controlled', scenarioId: scenario.scenarioId,
        scenarioHash: scenario.scenarioHash, captureMode: 'standard', revision, environment: {} });
      const run = await store.finalizeRun(runId, { status: 'partial', steps: [], assertions: [], evidence: { coverage: [], observations: [], clocks: [] } });
      results.push({ runId, artifactId: run.artifacts.find(artifact => artifact.kind === 'evidence').id });
    }
    return results;
  } finally { await store.close(); }
}

export async function researchJournalProbe(directory) {
  const store = join(directory, 'fixture-store');
  const [base, foreign] = await createFixtures(store);
  let connection = await openClient(store);
  const checks = [];
  let largestMcpResultBytes = 0;

  async function expect(name, action, errorCode) {
    const response = await connection.call(action);
    largestMcpResultBytes = Math.max(largestMcpResultBytes, Buffer.byteLength(JSON.stringify(response)));
    checks.push({ name, code: response.structuredContent?.error?.code ?? null, revision: response.structuredContent?.revision ?? null });
    assert.equal(response.structuredContent?.error?.code, errorCode, name);
    assert.equal(Boolean(response.isError), Boolean(errorCode), name);
    return response.structuredContent;
  }

  const create = { operation: 'create', goal: 'Isolate readiness delay in a synthetic workload', symptom: 'Local readiness task waits', requestId: 'create-fixture' };
  let created;
  let journal;
  try {
    const { tools } = await connection.client.listTools();
    assert.equal(tools.find(tool => tool.name === 'debug_research')?.inputSchema.type, 'object');
    created = await expect('create', create);
    const researchId = created.researchId;
    await expect('altered creation conflicts', { ...create, goal: 'Changed goal' }, 'CONFLICT');
    const append = { operation: 'appendHypothesis', researchId, expectedRevision: 1, statement: 'Network delay may precede readiness',
      evidenceRefs: [{ runId: base.runId, refId: base.artifactId }], requestId: 'hypothesis-one' };
    const first = await expect('append with immutable local reference', append);
    await expect('request fingerprint conflict', { ...append, statement: 'Different hypothesis' }, 'CONFLICT');
    await expect('foreign artifact rejected', { ...append, evidenceRefs: [{ runId: base.runId, refId: foreign.artifactId }],
      expectedRevision: 2, requestId: 'foreign' }, 'ARTIFACT_NOT_FOUND');
    await expect('stale writer revision rejected', { ...append, requestId: 'stale' }, 'CONFLICT');
    await expect('free-form authoritative hypothesis status rejected', { ...append, status: 'verified-in-scope' }, 'INVALID_ARGUMENT');

    const pending = new Promise(done => { connection.client.onclose = done; });
    const pid = connection.transport.pid;
    assert(Number.isSafeInteger(pid) && pid > 0);
    assert(process.kill(pid, 'SIGKILL'));
    const deadline = AbortSignal.timeout(6000);
    await Promise.race([pending, new Promise((_, reject) => deadline.addEventListener('abort', () => reject(deadline.reason), { once: true }))]);
    journal = join(store, 'research', researchId);
    await writeFile(join(journal, `.tmp-${randomUUID()}`), '{"incomplete event":');

    connection = await openClient(store);
    assert.deepEqual(await expect('same create after process death is idempotent', create), created);
    assert.deepEqual(await expect('same append after process death is idempotent', append), first);
    const firstPage = await expect('first persisted event page', { operation: 'read', researchId, limit: 1 });
    assert.equal(firstPage.summary.revision, 2);
    assert.equal(firstPage.summary.hypothesisCount, 1);
    assert.equal(firstPage.nextSequence, 1);
    const secondPage = await expect('second persisted event page', { operation: 'read', researchId, afterSequence: firstPage.nextSequence });
    assert.equal(secondPage.events[0].eventId, first.eventId);
    assert.deepEqual(secondPage.events[0].data.evidenceRefs, append.evidenceRefs);
    assert(!Object.hasOwn(secondPage.events[0], 'requestKey'));

    const next = { ...append, expectedRevision: 2, requestId: 'post-restart' };
    const competing = await Promise.all([connection.call(next), connection.call({ ...next, requestId: 'concurrent-other' })]);
    const codes = competing.map(response => response.structuredContent?.error?.code ?? null).sort();
    assert.deepEqual(codes, ['CONFLICT', null]);
    checks.push({ name: 'concurrent writers at the same revision', accepted: 1, conflicted: 1 });
    await connection.client.close();

    connection = await openClient(store, true);
    const offline = await expect('read-only replay', { operation: 'read', researchId });
    assert.equal(offline.summary.revision, 3);
    await expect('read-only journal mutation rejected', { ...next, requestId: 'read-only' }, 'UNSUPPORTED_CAPABILITY');
    await connection.client.close();

    const tampered = join(journal, '000002.json');
    const intact = await readFile(tampered, 'utf8');
    await writeFile(tampered, '{"truncated committed event":');
    connection = await openClient(store, true);
    await expect('truncated committed event rejected', { operation: 'read', researchId }, 'UNSAFE_ARTIFACT');
    await connection.client.close();

    const changed = JSON.parse(intact);
    changed.data.statement = 'Changed bytes under the same event identity';
    await writeFile(tampered, JSON.stringify(changed));
    connection = await openClient(store, true);
    await expect('mismatched semantic identity rejected', { operation: 'read', researchId }, 'UNSAFE_ARTIFACT');
    await connection.client.close();
    await writeFile(tampered, intact);
    assert(largestMcpResultBytes <= 32 * 1024);
    return { schemaVersion: 1, source: 'owned real MCP stdio child', researchId, checks, largestMcpResultBytes,
      platform: process.platform, arch: process.arch, node: process.version, processDeath: 'SIGKILL', finalRevision: 3 };
  } finally { await connection.client.close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const output = resolve(process.argv[2] ?? 'artifacts/AD-14');
  await mkdir(output, { recursive: true });
  const directory = await mkdtemp(join(output, 'run-'));
  const result = await researchJournalProbe(directory);
  await writeFile(join(directory, 'result.json'), `${JSON.stringify(result, null, 2)}\n`);
  console.log(join(directory, 'result.json'));
}
