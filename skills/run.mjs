import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { withLocalMcp } from './mcp-client.mjs';
import { runWorkflow, workflowNames } from './workflows.mjs';

try {
  const { positionals, values } = parseArgs({ allowPositionals: true, options: {
    input: { type: 'string' }, store: { type: 'string' }, server: { type: 'string' }, chrome: { type: 'string' }, 'read-only': { type: 'boolean' }, 'large-heap-analysis': { type: 'boolean' },
  } });
  const [name] = positionals;
  assert(positionals.length === 1 && workflowNames.includes(name) && values.input && values.store,
    'Usage: node <installed-runner> <workflow> --input <json> --store <owner-store> [--server <trusted-cli>] [--chrome <trusted-chrome>] [--read-only] [--large-heap-analysis]');
  const inputStat = await stat(values.input);
  assert(inputStat.isFile() && inputStat.size <= 256 * 1024, 'Expected a bounded JSON input file');
  const input = JSON.parse((await readFile(values.input, 'utf8')).replace(/^\uFEFF/, ''));
  const installed = new URL('./manifest.json', import.meta.url);
  const defaultServer = existsSync(installed) ? '../cli.mjs' : '../packages/server/dist/cli.mjs';
  const server = values.server ?? fileURLToPath(new URL(defaultServer, import.meta.url));
  const { result, stats } = await withLocalMcp({ server, store: values.store, chrome: values.chrome, readOnly: values['read-only'],
    largeHeapAnalysis: values['large-heap-analysis'] },
    api => runWorkflow(name, input, api));
  process.stdout.write(`${JSON.stringify({ ...result, transport: stats }, null, 2)}\n`);
  if (result.status !== 'complete') process.exitCode = 1;
} catch (error) {
  const code = error?.code ?? 'WORKFLOW_INPUT_OR_TRANSPORT';
  process.stdout.write(`${JSON.stringify({ status: 'failed', code })}\n`);
  process.exitCode = 1;
}
