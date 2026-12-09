import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ArtifactStore } from '../packages/server/src/storage/store.mjs';
import { normalizeCpuProfile } from '../packages/server/src/cpu-profile.mjs';
import { semanticHash } from '../packages/server/src/evidence/index.mjs';
import { registerCriteria } from '../packages/server/src/analysis/criteria.mjs';
import { makeAttempt, plan } from '../research/C34/run.mjs';

const canary = 'private-harness-fixture-canary';

async function fixtureMemory(store, mode, stages, { large = false } = {}) {
  const capture = await store.beginMemoryCapture({ mode });
  const sampling = mode === 'sampling';
  for (const stage of stages) {
    const raw = Buffer.from(JSON.stringify(sampling ? { head: {}, samples: [] } : {
      snapshot: { meta: { node_fields: ['type', 'name', 'id', 'self_size', 'edge_count'],
        node_types: [['synthetic', 'object'], 'string', 'number', 'number', 'number'],
        edge_fields: ['type', 'name_or_index', 'to_node'], edge_types: [['property'], 'string_or_number', 'node'] },
      node_count: 2, edge_count: 1 },
      nodes: [0, 0, 1, 0, 1, 1, 1, 3, (Number(stage[1]) + 1) * 8, 0],
      edges: [0, 1, 5], strings: ['', canary, ...(large && stage === 'S1' ? Array(425).fill('p'.repeat(60_000)) : [])],
    }));
    await writeFile(capture.paths[stage], raw, { mode: 0o600, flag: 'wx' });
    await capture.paths.checkpoint({
      stage, kind: sampling ? 'allocation-profile' : 'heap-snapshot', bytes: raw.length,
      sha256: createHash('sha256').update(raw).digest('hex'),
      namespace: 'b6d36740-baaa-445a-8ae6-8ca19f693d71', scope: { documentId: canary, isolateId: 'fixture-isolate', targetId: 'fixture-main' },
      ...(!sampling && { gcPolicy: 'snapshot-collection' }),
      ...(sampling && { summary: { samplingInterval: 32768, samples: 0, sampledBytes: 0, inclusion: 'live-only' } }),
    });
  }
  const complete = sampling || stages.length === 3;
  await capture.finish(complete ? 'complete' : 'partial', complete ? undefined : 'TIMEOUT');
  return capture.id;
}

async function seed(directory) {
  const store = await ArtifactStore.open(directory);
  try {
    const { runId } = await store.beginRun({ captureMode: 'cpu' });
    const origin = 'http://127.0.0.1:8124';
    const profile = {
      startTime: 1000, endTime: 5000,
      nodes: [{ id: 1, children: [2], callFrame: { functionName: '(root)', scriptId: '0', url: '', lineNumber: 0, columnNumber: 0 } },
        { id: 2, callFrame: { functionName: 'work', scriptId: '1', url: origin + '/fixture.js?token=' + canary, lineNumber: 1, columnNumber: 2 } }],
      samples: [2, 2, 2], timeDeltas: [1000, 1000, 1000],
    };
    const normalized = normalizeCpuProfile(runId, profile, { targetId: 'fixture', isolateId: 'fixture', origin, stable: true });
    assert.equal(normalized.coverage.status, 'complete');
    await store.finalizeRun(runId, { status: 'completed', cpuProfile: profile,
      evidence: { ...normalized, coverage: [normalized.coverage] } });

    const allocation = await fixtureMemory(store, 'sampling', ['S0']);
    const partialAtS1 = await fixtureMemory(store, 'three-snapshots', ['S0']);
    const partialAtS2 = await fixtureMemory(store, 'three-snapshots', ['S0', 'S1']);
    const largeTriple = await fixtureMemory(store, 'three-snapshots', ['S0', 'S1', 'S2'], { large: true });
    const registration = await registerCriteria(store, plan());
    const baseline = await makeAttempt(store, registration, 'baseline', 100);
    const current = await makeAttempt(store, registration, 'current', 98);
    return { runId, allocation, partialAtS1, partialAtS2, largeTriple, selection: {
      criteriaRef: registration.criteriaId, baselineRunIds: [baseline], currentRunIds: [current],
    } };
  } finally { await store.close(); }
}

export async function verifyInstalledWorkflows({ directory, runner, execute, cli, connect }) {
  await mkdir(directory);
  const store = join(directory, 'saved store');
  const { runId, allocation, partialAtS1, partialAtS2, largeTriple, selection } = await seed(store);
  const cases = [
    { name: 'cpu-hot-path', input: { runId }, expected: 'complete',
      direct: { name: 'debug_query', args: { runId, queryId: 'cpu.topFunctions', parameters: { topK: 10 }, limit: 10 } } },
    ...[allocation, partialAtS1, partialAtS2].map((artifactId, index) => ({
      name: index ? 'memory-three-snapshots' : 'allocation-pressure', input: { artifactId },
      expected: index ? 'partial' : 'complete', stages: index === 2 ? ['S0', 'S1'] : ['S0'],
      direct: { name: 'debug_memory', args: { mode: 'read', artifactId } },
    })),
    { name: 'regression-verification', input: selection, expected: 'complete' },
  ];

  const installed = [];
  for (const [index, entry] of cases.entries()) {
    const input = join(directory, `case-${index}.json`);
    await writeFile(input, JSON.stringify(entry.input), { mode: 0o600, flag: 'wx' });
    const args = [runner, entry.name, '--input', input, '--store', store, ...(entry.direct ? ['--read-only'] : [])];
    const output = execute(args, directory, entry.expected === 'partial' ? 1 : 0);
    assert.ok(!output.includes(canary));
    const result = JSON.parse(output);
    assert.equal(result.status, entry.expected);
    if (entry.stages) assert.deepEqual(result.result.stages.map(row => row.stage), entry.stages);
    if (entry.stages?.length === 2) {
      assert.equal(result.comparisons.length, 1);
      assert.equal(result.comparisons[0].items[0].sizeDelta, 8);
    } else if (entry.expected === 'partial') assert.equal(result.comparisons, undefined);
    installed.push(result);
  }
  const largeInput = join(directory, 'large-heap.json');
  await writeFile(largeInput, JSON.stringify({ artifactId: largeTriple }), { mode: 0o600, flag: 'wx' });
  const heapArgs = [runner, 'memory-three-snapshots', '--input', largeInput, '--store', store, '--read-only'];
  const largePartial = JSON.parse(execute(heapArgs, directory, 1));
  assert.equal(largePartial.status, 'partial');
  assert.equal(largePartial.comparisons.filter(item => item.reason === 'analysis-raw-bytes' && item.nextStep).length, 2);
  assert(largePartial.comparisons.every(item => item.baseline.artifactId === largeTriple && item.current.artifactId === largeTriple));
  const largeComplete = JSON.parse(execute([...heapArgs, '--large-heap-analysis'], directory));
  assert.equal(largeComplete.status, 'complete');
  assert.deepEqual(largeComplete.comparisons.map(item => item.items[0].sizeDelta), [8, 8, 16]);
  assert(!JSON.stringify([largePartial, largeComplete]).includes(canary));
  const offlineAudit = JSON.parse(execute([cli, 'doctor', '--offline', '--read-only', '--probe-mcp', '--store-dir', store], directory));
  assert.equal(offlineAudit.store, 'read-only');
  assert.equal(offlineAudit.storeOwnership, process.getuid ? 'current-user' : 'unknown');
  assert.equal(offlineAudit.localMcp.capabilities.readOnly, true);
  assert.equal(offlineAudit.hostSession.status, 'unknown');

  // Run direct tools in a fresh server against exactly the inputs used by the installed scripts.
  const client = await connect(store);
  try {
    async function call(name, args) {
      const result = await client.callTool({ name, arguments: args }, { timeout: 5000 });
      assert.notEqual(result.isError, true, name);
      return result.structuredContent;
    }
    async function job(name, args) {
      const { jobId } = await call(name, args);
      for (let attempt = 0; attempt < 100; attempt++) {
        const status = await call('debug_status', { jobId });
        if (status.terminal) {
          assert.equal(status.state, 'succeeded');
          return status.result;
        }
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      assert.fail('Timed out waiting for ' + name);
    }
    const rows = [{ workflow: 'memory-three-snapshots', status: 'complete', largeOptIn: true,
      digest: semanticHash(largeComplete.comparisons) }];
    for (const [index, entry] of cases.entries()) {
      if (!entry.direct) continue;
      const direct = await call(entry.direct.name, entry.direct.args);
      const digest = semanticHash(installed[index].result);
      assert.equal(digest, semanticHash(direct));
      rows.push({ workflow: entry.name, status: entry.expected, stages: entry.stages, digest });
    }
    const { comparisonId } = await job('debug_compare', selection);
    const { verificationId, verdict } = await job('debug_verify', { comparisonId, criteriaRef: selection.criteriaRef });
    const details = { runId: selection.baselineRunIds[0], refId: verificationId, detail: 'evidence' };
    const { verification } = await call('debug_inspect', details);
    assert.equal(verdict, 'fail');
    assert.equal(verification.status, 'fail');
    assert.equal(installed.at(-1).verificationId, verificationId);
    const digest = semanticHash(installed.at(-1).verdict);
    assert.equal(digest, semanticHash(verification));
    rows.push({ workflow: 'regression-verification', status: 'complete', verdict, digest });
    return rows;
  } finally {
    await client.close();
    const audit = await readFile(join(store, 'audit.current.ndjson'), 'utf8');
    assert.ok(!audit.includes(canary));
    const events = audit.trim().split('\n').map(line => JSON.parse(line));
    assert.ok(events.some(event => event.kind === 'lifecycle' && event.name === 'stdio.start' &&
      event.type === 'finish' && event.outcome === 'ok'));
    const inspected = events.find(event => event.kind === 'request' && event.name === 'debug_inspect' &&
      event.type === 'finish' && event.outcome === 'ok' && event.refs.refId?.startsWith('verification-'));
    assert.ok(inspected, 'Expected a server audit finish for the stored verification');
    assert.ok(events.some(event => event.type === 'start' && event.id === inspected.id));
    assert.ok(events.some(event => event.kind === 'job' && event.type === 'finish' &&
      event.name === 'debug_verify' && event.refs.verificationId === inspected.refs.refId));
  }
}
