import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { serveDemo } from '../../../scripts/serve.mjs';

const [chromePath, perfettoPath, output = 'artifacts/mcp-a6', cli = 'packages/server/dist/cli.mjs'] = process.argv.slice(2);
assert(chromePath && perfettoPath, 'Usage: node webmcp-stdio-probe.mjs <chrome> <perfetto> [output] [built CLI]');
await mkdir(output, { recursive: true });
const storeDir = await mkdtemp(join(resolve(output), 'webmcp-'));
const demo = await serveDemo();
const client = new Client({ name: 'agentic-debugger-webmcp-smoke', version: '1.0.0' });
const transport = new StdioClientTransport({ command: process.execPath, stderr: 'inherit', args: [resolve(cli),
  '--chrome-path', resolve(chromePath), '--perfetto-path', resolve(perfettoPath), '--store-dir', storeDir, '--offline', '--experimental-webmcp'] });

async function call(name, args) {
  const result = await client.callTool({ name, arguments: args });
  assert(!result.isError, JSON.stringify(result));
  return result.structuredContent;
}

async function awaitJob(job) {
  assert(job?.jobId, 'Expected a job ID');
  const deadline = performance.now() + 20000;
  while (performance.now() < deadline) {
    const outcome = await call('debug_status', { jobId: job.jobId });
    if (outcome.state === 'succeeded') return outcome.result;
    assert(!['failed', 'cancelled', 'interrupted'].includes(outcome.state), JSON.stringify(outcome));
    await delay(50);
  }
  throw new Error('Public workflow did not reach a terminal state in 20 s');
}

try {
  await client.connect(transport);
  const capabilities = await call('debug_capabilities', {});
  assert.equal(capabilities.backends.webmcp.status, 'experimental');
  assert(capabilities.modes.includes('extended'));
  const { sessionId } = await awaitJob(await call('debug_connect', { url: demo.origin }));
  const observations = [];
  for (const [mode, query] of [['instrumented', '?debug=1&webmcp=1'], ['ordinary', ''], ['extended', '?fixture=handler']]) {
    const recorded = await awaitJob(await call('debug_record', { sessionId, capture: mode === 'extended' ? 'extended' : 'standard', scenario: {
      schemaVersion: 1, name: mode, startUrl: `${demo.origin}/${query}`,
      steps: [
        { id: 'query', action: 'fill', locator: { css: '#items-query' }, value: 'bracket' },
        { id: 'submit', action: 'click', locator: { css: '#search button' } },
        { id: 'wait', action: 'waitFor', condition: { kind: 'elementCount', locator: { css: '#items li' }, count: 2 } },
      ],
      assertions: [{ id: 'healthy', kind: 'noPageErrors' }],
    } }));
    const [runId] = recorded.runIds;
    const app = await call('debug_query', { runId, queryId: 'app.operations', parameters: {} });
    const layout = await call('debug_query', { runId, queryId: 'layout.events', parameters: {} });
    if (mode === 'instrumented') assert(app.rows.some(item => item.sourceId === 'webmcp-snapshot'));
    if (mode === 'ordinary') {
      assert.equal(app.rows.length, 0);
      assert.equal(app.coverageStatus, 'unavailable');
    }
    if (mode === 'extended') assert(layout.coverage.some(item => item.sourceId === 'browser-loaf' && item.status === 'complete'));
    observations.push({ mode, runId, app, layout });
  }
  await awaitJob(await call('debug_close', { sessionId }));
  const resultPath = join(storeDir, 'stdio-webmcp-probe.json');
  await writeFile(resultPath, JSON.stringify({ node: process.version, capabilities, observations }, null, 2), { mode: 0o600 });
  console.log(resultPath);
} finally {
  try { await client.close(); } finally { await demo.close(); }
}
