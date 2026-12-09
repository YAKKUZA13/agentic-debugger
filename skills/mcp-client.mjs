import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Client, SdkError, SdkErrorCode } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

export async function withLocalMcp({ server, store, chrome, readOnly, largeHeapAnalysis }, fn) {
  const client = new Client({ name: 'agentic-debugger-script-first', version: '1.0.0' });
  const transport = new StdioClientTransport({ command: process.execPath, stderr: 'ignore',
    args: [resolve(server), '--store-dir', resolve(store), '--offline',
      ...(chrome ? ['--chrome-path', resolve(chrome)] : []), ...(readOnly ? ['--read-only'] : []), ...(largeHeapAnalysis ? ['--large-heap-analysis'] : [])],
    maxBufferSize: 64 * 1024,
  });
  const stats = { calls: {}, receivedBytes: 0 };

  async function call(name, args) {
    stats.calls[name] = (stats.calls[name] ?? 0) + 1;
    const response = await client.callTool({ name, arguments: args }, { timeout: 42000 });
    stats.receivedBytes += Buffer.byteLength(JSON.stringify(response));
    if (response.isError || !response.structuredContent) {
      const code = response.structuredContent?.error?.code ?? 'MCP_CONTRACT';
      throw Object.assign(new Error(`${name} ${code}`), { code });
    }
    return response.structuredContent;
  }

  async function waitFor(jobId, budget) {
    const end = performance.now() + budget;
    let wait = 35;
    while (performance.now() < end) {
      const status = await call('debug_status', { jobId });
      if (status.terminal) return status;
      await delay(wait);
      wait = Math.min(300, wait * 2);
    }
  }

  function transportCode(error) {
    if (!(error instanceof SdkError)) return undefined;
    if (error.code === SdkErrorCode.RequestTimeout) return 'TRANSPORT_TIMEOUT';
    if ([SdkErrorCode.ConnectionClosed, SdkErrorCode.NotConnected, SdkErrorCode.SendFailed].includes(error.code)) return 'TRANSPORT_DISCONNECTED';
  }

  async function job(name, args, budget = 120000) {
    const { jobId } = await call(name, args);
    try {
      const finished = await waitFor(jobId, budget);
      if (finished) return finished;
      await call('debug_cancel', { jobId });
      return await waitFor(jobId, 5000) ?? { jobId, state: 'interrupted', error: { code: 'CLIENT_WAIT_TIMEOUT' } };
    } catch (error) {
      const code = transportCode(error);
      if (!code) throw error;
      return { jobId, state: 'interrupted', error: { code } };
    }
  }

  try {
    await client.connect(transport, { timeout: 8000 });
    return { result: await fn({ call, job }), stats };
  } catch (error) {
    const code = transportCode(error);
    if (!code) throw error;
    throw Object.assign(new Error(code), { code });
  } finally { await client.close().catch(() => {}); }
}
