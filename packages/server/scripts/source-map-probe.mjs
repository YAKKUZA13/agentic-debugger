import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

const [chrome, perfetto, output = 'artifacts/mcp-a0/probe'] = process.argv.slice(2);
assert(chrome && perfetto, 'Usage: node source-map-probe.mjs <chrome> <perfetto> [output]');
await mkdir(output, { recursive: true });
const session = await mkdtemp(join(resolve(output), 'source-map-'));
const workspace = join(session, 'workspace');
await mkdir(join(workspace, 'assets'), { recursive: true });
await mkdir(join(workspace, 'src'));
await writeFile(join(workspace, 'src', 'fixture.ts'), 'export const fixture = 1;\n\n\n\nexport const line = 5;');
await writeFile(join(workspace, 'assets', 'main.js.map'), JSON.stringify({
  version: 3, file: 'main.js', sources: ['../src/fixture.ts'], names: [], mappings: 'AAIE',
}));
const privateMessage = 'FIXTURE_PRIVATE_ERROR_MESSAGE';
const serving = createServer((request, response) => {
  if (request.url === '/') {
    response.writeHead(200, { 'content-type': 'text/html' })
      .end('<!doctype html><title>Local source map fixture</title><button id="throw">Run</button><output id="result">Ready</output><script src="/assets/main.js"></script>');
  } else if (request.url === '/assets/main.js') {
    response.writeHead(200, { 'content-type': 'text/javascript' })
      .end(`document.querySelector('#throw').onclick=()=>{document.querySelector('#result').textContent='Processed';throw new Error('${privateMessage}');};`);
  } else {
    response.writeHead(404).end();
  }
});
await new Promise((ok, reject) => {
  serving.once('error', reject);
  serving.listen(0, '127.0.0.1', ok);
});
const url = `http://127.0.0.1:${serving.address().port}/`;
const client = new Client({ name: 'agentic-debugger-source-map-probe', version: '1.0.0' });
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [
    fileURLToPath(new URL('../dist/cli.mjs', import.meta.url)), '--offline', '--store-dir', join(session, 'store'),
    '--source-map-dir', workspace, '--chrome-path', resolve(chrome), '--perfetto-path', resolve(perfetto),
  ],
  stderr: 'inherit',
});

async function call(name, args) {
  const result = await client.callTool({ name, arguments: args });
  assert.notEqual(result.isError, true, JSON.stringify(result.structuredContent));
  assert.ok(result.structuredContent, `Missing structured result for ${name}`);
  return result.structuredContent;
}

async function complete(name, args) {
  const accepted = await call(name, args);
  assert.ok(accepted.jobId, `Job was not accepted for ${name}`);
  const deadline = performance.now() + 30_000;
  while (performance.now() < deadline) {
    const status = await call('debug_status', { jobId: accepted.jobId });
    if (status.state === 'succeeded') return status.result;
    assert.ok(!['failed', 'cancelled', 'interrupted'].includes(status.state), JSON.stringify(status));
    await delay(50);
  }
  assert.fail(`Job did not reach terminal state for ${name}`);
}

try {
  await client.connect(transport);
  const { sessionId } = await complete('debug_connect', { url });
  const { runIds: [runId] } = await complete('debug_record', {
    sessionId, scenario: {
      schemaVersion: 1, name: 'source-map-fixture', startUrl: url,
      steps: [{ id: 'click', action: 'click', locator: { css: '#throw' } }],
      assertions: [{ id: 'done', kind: 'textVisible', text: 'Processed' }],
      measurement: { settleMs: 200, maxCaptureMs: 10000 },
    },
  });
  const errors = await call('debug_query', { runId, queryId: 'runtime.errors', parameters: {} });
  assert.equal(errors.rows.length, 1, JSON.stringify(errors));
  const result = await call('debug_inspect', { runId, refId: errors.rows[0].id });
  assert.equal(result.observation.data.generatedLine, 1, JSON.stringify(result));
  assert.equal(result.sourceMap.status, 'mapped', JSON.stringify(result));
  assert.deepEqual(result.sourceMap.original, { source: 'src/fixture.ts', line: 5, column: 2 });
  assert.ok(!JSON.stringify(result).includes(privateMessage));
  await complete('debug_close', { sessionId });
  const report = { node: process.version, os: process.platform, arch: process.arch, runId, observationId: errors.rows[0].id, sourceMap: result.sourceMap };
  await writeFile(join(session, 'source-map-probe.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ report: join(session, 'source-map-probe.json'), ...report }));
} finally {
  try { await client.close(); }
  finally { await new Promise(resolve => serving.close(resolve)); }
}
