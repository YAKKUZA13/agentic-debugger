import { constants } from 'node:fs';
import { access, lstat, readFile, realpath } from 'node:fs/promises';
import { dirname, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client, SdkError, SdkErrorCode } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { version } from './version.mjs';

export const cliPath = fileURLToPath(new URL('./cli.mjs', import.meta.url));

export async function installedSkills() {
  const directory = new URL('./skills/', import.meta.url);
  const manifest = JSON.parse(await readFile(new URL('manifest.json', directory), 'utf8')) as {
    version: string; workflows: string[];
  };
  if (manifest.version !== version) throw new Error('Skills version mismatch');
  const runner = new URL('run.mjs', directory);
  await Promise.all([runner, new URL('mcp-client.mjs', directory), new URL('workflows.mjs', directory), ...manifest.workflows.map(name => new URL(name + '/SKILL.md', directory))]
    .map(file => access(file, constants.R_OK)));
  return { ...manifest, path: fileURLToPath(directory), runner: fileURLToPath(runner) };
}

export async function pinnedDependencies() {
  return JSON.parse(await readFile(new URL('./dependency-pins.json', import.meta.url), 'utf8')) as
    Record<string, { version: string; integrity: string }>;
}

export async function inspectStore(directory: string, readOnly: boolean) {
  let candidate = directory;
  let ownership: 'current-user' | 'other-user' | 'unknown' = 'unknown';
  while (true) {
    try {
      const current = await lstat(candidate);
      if (!current.isDirectory() || current.isSymbolicLink() || relative(candidate, await realpath(candidate)) !== '') break;
      if (candidate === directory && process.getuid) ownership = process.getuid() === current.uid ? 'current-user' : 'other-user';
      await access(candidate, constants.X_OK | (readOnly ? constants.R_OK : constants.W_OK));
      return { access: readOnly ? 'read-only' : 'writable', ownership };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || readOnly) break;
      const parent = dirname(candidate);
      if (parent === candidate) break;
      candidate = parent;
    }
  }
  return { access: 'unavailable', ownership };
}

export async function localMcpProbe(args: string[]) {
  const client = new Client({ name: 'agentic-debugger-doctor', version });
  const transport = new StdioClientTransport({
    command: process.execPath, args: [cliPath, '--offline', ...args], stderr: 'ignore',
    maxBufferSize: 1024 * 1024,
  });
  const options = { timeout: 8000 };
  let stage = 'initialize';
  try {
    await client.connect(transport, options);
    const server = client.getServerVersion();
    if (server?.name !== 'agentic-debugger' || server.version !== version) return { status: 'contract-error', stage };
    stage = 'tools/list';
    const { tools } = await client.listTools(undefined, options);
    stage = 'resources/list';
    const { resources } = await client.listResources(undefined, options);
    stage = 'debug_capabilities';
    const result = await client.callTool({ name: stage, arguments: {} }, options);
    if (result.isError || (result.structuredContent as { version?: string } | undefined)?.version !== version) return { status: 'tool-error', stage };
    return { status: 'available', server, tools, resources, capabilities: result.structuredContent };
  } catch (error) {
    let status = stage === 'initialize' ? 'startup-failed' : 'protocol-error';
    if (error instanceof SdkError && error.code === SdkErrorCode.RequestTimeout) status = 'transport-timeout';
    if (error instanceof SdkError && error.code === SdkErrorCode.ConnectionClosed) status = 'transport-disconnected';
    return { status, stage };
  } finally {
    await client.close().catch(() => {});
  }
}
