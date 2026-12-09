import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { withLocalMcp } from '../../../skills/mcp-client.mjs';
import { test } from 'node:test';
import { assessDispatch } from '../../../research/AD-12/host-dispatch.mjs';

test('host-side denial, timeout and missing registration are distinct from dispatched failures', () => {
  for (const hostOutcome of ['denied', 'approval-timeout', 'unavailable']) {
    assert.equal(assessDispatch({ hostDispatch: false, hostOutcome }).outcome, 'host-' + hostOutcome);
    assert.equal(assessDispatch({ hostOutcome }).outcome, 'unknown');
    assert.equal(assessDispatch({ hostDispatch: true, hostOutcome }).outcome, 'unknown');
  }
  const jobId = 'job-12345678-1234-1234-1234-123456789abc';
  assert.deepEqual(assessDispatch({ hostDispatch: true, serverOutcome: 'TIMEOUT', jobId }),
    { outcome: 'server-timeout', dispatched: 'confirmed', checkpoint: { jobId } });
  assert.equal(assessDispatch({ transportCode: 'TRANSPORT_TIMEOUT' }).outcome, 'transport-timeout');
  assert.equal(assessDispatch({ transportCode: 'TRANSPORT_DISCONNECTED' }).outcome, 'transport-disconnected');
  assert.equal(assessDispatch({ hostDispatch: false, hostOutcome: 'denied', serverOutcome: 'TIMEOUT' }).outcome, 'unknown');
  assert.deepEqual(assessDispatch({ jobId: 'private raw data' }), { outcome: 'unknown', dispatched: 'unknown', checkpoint: null });
});

test('script-first stops after a real stdio disconnect and keeps the accepted job reference', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'agentic-dispatch-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const cli = join(directory, 'fixture.mjs');
  const jobId = 'job-12345678-1234-1234-1234-123456789abc';
  await writeFile(cli, `
    import { Server } from ${JSON.stringify(import.meta.resolve('@modelcontextprotocol/server'))};
    import { StdioServerTransport } from ${JSON.stringify(import.meta.resolve('@modelcontextprotocol/server/stdio'))};
    const server = new Server({ name: 'local-disconnect-fixture', version: '1.0.0' }, { capabilities: { tools: {} } });
    server.setRequestHandler('tools/call', ({ params }) => {
      if (params.name === 'debug_status') process.exit(0);
      return { content: [], structuredContent: { accepted: true, jobId: ${JSON.stringify(jobId)} } };
    });
    await server.connect(new StdioServerTransport());
  `);
  const { result, stats } = await withLocalMcp({ server: cli, store: directory }, api => api.job('debug_record', {}, 5000));
  assert.deepEqual(result, { jobId, state: 'interrupted', error: { code: 'TRANSPORT_DISCONNECTED' } });
  assert.deepEqual(stats.calls, { debug_record: 1, debug_status: 1 });
});
