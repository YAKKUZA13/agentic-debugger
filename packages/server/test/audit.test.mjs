import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { AuditLog, summarizeAudit } from '../src/audit.mjs';
import { assertDevToolsResult } from '../src/browser.mjs';
import { JobManager } from '../src/jobs.mts';

async function temporaryStore(context) {
  const parent = await realpath(tmpdir());
  const directory = await mkdtemp(join(parent, 'agentic-audit-'));
  context.after(async () => {
    const target = await realpath(directory);
    if (dirname(target) === parent && basename(target).startsWith('agentic-audit-')) await rm(target, { recursive: true, force: true });
  });
  return directory;
}

const utf8Bytes = value => Buffer.byteLength(JSON.stringify(value), 'utf8');
const readEvents = async directory => (await readFile(join(directory, 'audit.current.ndjson'), 'utf8'))
  .trim().split('\n').map(line => JSON.parse(line));

test('audit correlates concurrent requests, nested upstream calls and job cancellation without logging data', async context => {
  const directory = await temporaryStore(context);
  const audit = await AuditLog.open(directory);
  const manager = await JobManager.open(directory, { audit });
  const canary = 'private-auth-request-selector-⚙';
  let jobReady;
  const started = new Promise(resolve => { jobReady = resolve; });

  const args = { requestId: canary };
  const submit = execute => {
    const span = audit.begin('request', 'debug_record', { args, inputBytes: utf8Bytes(args), host: { name: canary, version: '1.0' } });
    return audit.within(span, async () => {
      const job = await manager.submit('debug_record', args, execute);
      audit.finish(span, { outcome: 'accepted', refs: job, outputBytes: utf8Bytes(job) });
      return job;
    });
  };
  const job = await submit(async (signal, phase) => {
    phase('capture');
    jobReady();
    try {
      await audit.measureUpstream('devtools-mcp', 'performance_start_trace', { page: canary }, async () => {
        await delay(5000, undefined, { signal });
      });
    } catch (error) {
      assert.equal(error.name, 'AbortError');
      throw error;
    }
  });
  await started;
  const repeated = await submit(() => assert.fail('Duplicate submitted a second job'));
  assert.equal(repeated.jobId, job.jobId);

  await Promise.all(['debug_status', 'debug_cancel'].map(async name => {
    const span = audit.begin('request', name, { args: job });
    await audit.within(span, async () => {
      const result = name === 'debug_status' ? manager.status(job.jobId) : manager.cancel(job.jobId);
      audit.finish(span, { refs: result, outputBytes: utf8Bytes(result) });
    });
  }));
  await manager.shutdown();
  const summary = await audit.summary();
  await audit.close();
  assert.equal(manager.status(job.jobId).state, 'cancelled');
  assert.equal(summary.byOperation['request:debug_record'].accepted, 2);
  assert.equal(summary.byOperation['request:debug_record'].idempotentReplays, 1);
  assert.equal(summary.byOperation['request:debug_record'].inputBytes, 2 * utf8Bytes(args));
  assert.equal(summary.byOperation['job:debug_record'].cancelled, 1);
  assert.equal(summary.byOperation['phase:capture'].cancelled, 1);
  assert.equal(summary.byOperation['upstream:performance_start_trace'].cancelled, 1);
  assert.equal(summary.incomplete.active, 0);
  const events = await readEvents(directory);
  const jobStart = events.find(event => event.kind === 'job' && event.type === 'start');
  const upstreamStart = events.find(event => event.kind === 'upstream' && event.type === 'start');
  assert.equal(jobStart.refs.jobId, job.jobId);
  assert.equal(upstreamStart.parentId, jobStart.id);
  assert.equal(upstreamStart.rootId, jobStart.parentId);
  assert.ok(events.some(event => event.polling && event.name === 'debug_status'));
  assert.ok(events.every(event => !JSON.stringify(event).includes(canary)));
  assert.ok(events.filter(event => event.type === 'finish').every(event => event.elapsedMs >= 0));
});

test('pinned DevTools trace error text is counted without persisting result text', async context => {
  const directory = await temporaryStore(context);
  const audit = await AuditLog.open(directory);
  const secret = 'fixture-private-text';
  const cases = [
    ['performance_stop_trace', 'Error: no active performance trace recording to stop.'],
    ['performance_start_trace', 'Error: a performance trace is already running.'],
  ];
  for (const [name, text] of cases) {
    const response = { content: [{ type: 'text', text: text + secret }] };
    await assert.rejects(audit.measureUpstream('devtools-mcp', name, {}, async () => response, undefined,
      value => assertDevToolsResult(name, value)), { code: 'CAPTURE_FAILED' });
    const recorded = (await audit.summary()).byOperation['upstream:' + name];
    assert.equal(recorded.failed, 1);
    assert.equal(recorded.outputBytes, utf8Bytes(response));
  }
  assert.doesNotThrow(() => assertDevToolsResult('list_pages', { content: [{ type: 'text', text: cases[0][1] }] }));
  await audit.close();
  assert.ok(!(await readFile(join(directory, 'audit.current.ndjson'), 'utf8')).includes(secret));
});

test('audit keeps two bounded segments and reports prior incomplete or malformed records', async context => {
  const directory = await temporaryStore(context);
  const log = await AuditLog.open(directory, { maxSegmentBytes: 2400 });
  for (let index = 0; index < 12; index += 1) log.finish(log.begin('request', 'debug_status'));
  log.begin('job', 'debug_close');
  await log.close();
  const current = join(directory, 'audit.current.ndjson');
  const prior = join(directory, 'audit.previous.ndjson');
  assert.ok((await stat(current)).size <= 2400);
  assert.ok((await stat(prior)).size <= 2400);
  await writeFile(current, '{partial', { flag: 'a' });
  const restarted = await AuditLog.open(directory, { readOnly: true, maxSegmentBytes: 2400 });
  assert.equal(restarted.begin('request', 'debug_status'), undefined);
  const report = await restarted.summary();
  assert.equal(report.incomplete.active, 0);
  assert.equal(report.incomplete.prior, 1);
  assert.equal(report.incomplete.malformed, 1);
  await restarted.close();
});

test('offline replay produces exact counts independent of serialized wall timestamps', () => {
  const operation = { schemaVersion: 1, kind: 'request', name: 'debug_verify', id: 'check-1', processId: 'old' };
  const start = { ...operation, type: 'start', inputBytes: 81, wallTime: '2026-01-01T00:00:00Z' };
  const finish = { ...operation, type: 'finish', outcome: 'failed', outputBytes: 47, elapsedMs: 3.125, code: 'BUSY' };
  const report = summarizeAudit([[start, finish].map(item => JSON.stringify(item)).join('\n')], 'new');
  assert.deepEqual(report.byOperation['request:debug_verify'], {
    started: 1, finished: 1, failed: 1, cancelled: 0, accepted: 0, idempotentReplays: 0,
    inputBytes: 81, outputBytes: 47, elapsedMsSum: 3.125,
  });
  assert.deepEqual(report.errors, { BUSY: 1 });
});

test('real C0 requests retain opaque research and campaign correlation without payload leakage', async context => {
  const store = await temporaryStore(context);
  const cli = fileURLToPath(new URL('../dist/cli.mjs', import.meta.url));
  const client = new Client({ name: 'c0-audit-fixture', version: '1.0.0' });
  const transport = new StdioClientTransport({ command: process.execPath, args: [cli, '--offline', '--store-dir', store] });
  const canary = 'private-test-goal-and-selector-⚙';
  const request = async (name, args) => {
    const reply = await client.callTool({ name, arguments: args }, { timeout: 5000 });
    assert(!reply.isError, name);
    return reply.structuredContent;
  };
  async function job(name, args) {
    const { jobId } = await request(name, args);
    const deadline = AbortSignal.timeout(6000);
    while (true) {
      const state = await request('debug_status', { jobId });
      if (state.terminal) {
        assert.equal(state.state, 'succeeded');
        return state.result;
      }
      await delay(20, undefined, { signal: deadline });
    }
  }
  let research;
  let campaign;
  try {
    await client.connect(transport, { timeout: 5000 });
    const registered = await job('debug_criteria', { plan: { scenario: { schemaVersion: 1, name: 'c0-audit',
      startUrl: 'http://127.0.0.1:4173/', steps: [{ id: 'ready', action: 'waitFor', condition: { kind: 'textVisible', text: canary } }],
      assertions: [{ id: 'errors', kind: 'noPageErrors' }] },
    arms: { baseline: 'base', current: 'proposed' }, captureProfile: 'standard', samplePlan: { attemptsPerArm: 1, minSuccessfulRunsPerVariant: 1 },
    metrics: [{ criterionId: 'target', metricId: 'network.duration.max', definitionVersion: '1', operator: 'decreaseByAtLeast', value: 0.1, unit: 'ratio' }] } });
    research = await request('debug_research', { operation: 'create', goal: canary });
    const bound = await request('debug_research', { operation: 'registerExperiment', researchId: research.researchId,
      expectedRevision: research.revision, criteriaId: registered.criteriaId });
    campaign = await job('debug_campaign', { operation: 'plan', researchId: research.researchId,
      expectedRevision: bound.revision, seed: 1, maxWorkUnits: 8, readinessStepId: 'ready' });
  } finally { await client.close(); }
  const events = await readEvents(store);
  assert(events.some(event => event.kind === 'request' && event.name === 'debug_research' && event.type === 'finish' &&
    event.refs.researchId === research.researchId && event.refs.eventId === research.eventId));
  assert(events.some(event => event.kind === 'job' && event.name === 'debug_campaign' && event.type === 'finish' &&
    event.refs.researchId === research.researchId && event.refs.campaignId === campaign.campaignId));
  assert(events.every(event => !JSON.stringify(event).includes(canary)));
});

test('a real stdio client sees the same bounded request counts and sizes as the server audit', async context => {
  const store = await temporaryStore(context);
  const cli = fileURLToPath(new URL('../dist/cli.mjs', import.meta.url));
  const client = new Client({ name: 'audit-external', version: '1.0.0' });
  const transport = new StdioClientTransport({ command: process.execPath, args: [cli, '--offline', '--store-dir', store] });
  const trace = [];
  try {
    await client.connect(transport);
    await client.listTools();
    for (const [name, args] of [
      ['debug_capabilities', {}],
      ['debug_page', { sessionId: 'canary-browser-url', view: 'summary' }],
      ['debug_status', { jobId: 'canary-private-⚙' }],
      ['debug_status', { jobId: 'job-12345678-1234-1234-1234-123456789abc' }],
    ]) {
      const result = await client.callTool({ name, arguments: args });
      trace.push({ name, failed: result.isError === true, inputBytes: utf8Bytes(args), outputBytes: utf8Bytes(result) });
    }
    const response = await client.readResource({ uri: 'debug://usage' });
    const text = response.contents[0].text;
    assert.ok(utf8Bytes(response) <= 32 * 1024);
    const summary = JSON.parse(text);
    assert.equal(summary.status, 'available');
    const operations = Object.groupBy(trace, item => item.name);
    for (const [name, items] of Object.entries(operations)) {
      const recorded = summary.byOperation['request:' + name];
      assert.equal(recorded.finished, items.length);
      assert.equal(recorded.failed, items.filter(item => item.failed).length);
      assert.equal(recorded.inputBytes, items.reduce((total, item) => total + item.inputBytes, 0));
      assert.equal(recorded.outputBytes, items.reduce((total, item) => total + item.outputBytes, 0));
    }
    assert.equal(summary.byOperation['request:tools/list'].finished, 1);
    assert.ok(!text.includes('canary-private') && !text.includes('audit-external'));
  } finally { await client.close(); }
  if (process.env.AGENTIC_DEBUGGER_AUDIT_RESULT) {
    await writeFile(process.env.AGENTIC_DEBUGGER_AUDIT_RESULT, JSON.stringify({
      schemaVersion: 1, node: process.version, os: process.platform, requestTotals: trace,
      result: 'matched server counts, byte totals, errors and response bound', gpu: 'not used',
    }, null, 2) + '\n');
  }
});
