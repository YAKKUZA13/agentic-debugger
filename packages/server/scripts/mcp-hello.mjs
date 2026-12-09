import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { McpServer } from '@modelcontextprotocol/server';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { z } from 'zod';

if (process.argv[2] === '--stdio') {
  const server = new McpServer({ name: 'agentic-debugger-hello', version: '0.2.0' });
  server.registerTool('hello', {
    inputSchema: z.strictObject({ name: z.string().min(1).max(12) }),
    outputSchema: z.strictObject({ greeting: z.string() }),
  }, ({ name }) => ({ structuredContent: { greeting: `Hello ${name}` }, content: [{ type: 'text', text: 'Hello' }] }));
  await server.connect(new StdioServerTransport());
} else {
  const client = new Client({ name: 'agentic-debugger-hello-probe', version: '1.0.0' });
  const transport = new StdioClientTransport({
    command: process.execPath, args: [fileURLToPath(import.meta.url), '--stdio'], stderr: 'pipe',
  });
  const protocolErrors = [];
  client.onerror = error => protocolErrors.push(error);
  try {
    await client.connect(transport);
    const tools = await client.listTools();
    assert.deepEqual(tools.tools.map(tool => tool.name), ['hello']);
    const good = await client.callTool({ name: 'hello', arguments: { name: 'catalog' } });
    assert.deepEqual(good.structuredContent, { greeting: 'Hello catalog' });
    const bad = await client.callTool({ name: 'hello', arguments: { name: 7 } });
    assert.equal(bad.isError, true);
    assert.deepEqual(protocolErrors, []);
    console.log(JSON.stringify({ node: process.version, sdk: '2.4.0', server: client.getServerVersion(), tools: tools.tools.map(tool => tool.name), structure: 'pass', invalidInput: 'pass', transportErrors: protocolErrors.length }));
  } finally {
    await client.close();
  }
}
