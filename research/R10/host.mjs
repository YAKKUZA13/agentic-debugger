import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { collectHostUsage } from '../AD-12/host-usage.mjs';

export const sha256 = value => createHash('sha256').update(value).digest('hex');
const maxBytes = 1024 * 1024;
const safeName = name => typeof name === 'string' && /^[-_a-zA-Z0-9.]{1,96}$/.test(name) ? name : undefined;
const collaborationTools = new Set(['spawn_agent', 'wait', 'wait_agent', 'close_agent', 'send_input', 'send_message', 'agent_status']);
const toolKinds = new Set(['dynamic_tool_call', 'collab_tool_call', 'mcp_tool_call', 'command_execution', 'web_search', 'file_change']);

function parseEvents(stream) {
  return stream.split(/\r?\n/).flatMap(line => {
    try { return [JSON.parse(line)]; } catch { return []; }
  });
}

function telemetry(events) {
  const toolEvents = [];
  const eventCounts = {};
  const aliases = new Map();
  let observedAgentLaunch = false;
  let observedNativeWait = false;
  let unexpectedCalls = 0;
  for (const event of events) {
    const type = safeName(event?.type);
    if (type) eventCounts[type] = (eventCounts[type] ?? 0) + 1;
    const item = event?.item;
    if (!toolKinds.has(item?.type)) continue;
    const name = safeName(item.tool ?? item.name);
    const completed = event.type === 'item.completed' && ['completed', 'succeeded'].includes(item.status);
    const native = item.type === 'collab_tool_call' && collaborationTools.has(name);
    const ids = Array.isArray(item.receiver_thread_ids) ? item.receiver_thread_ids : [];
    const receivers = ids.filter(id => typeof id === 'string' && id.length <= 96).slice(0, 8).map(id => {
      if (!aliases.has(id)) aliases.set(id, `child-${aliases.size + 1}`);
      return aliases.get(id);
    });
    if (native && completed && name === 'spawn_agent' && receivers.length === 1) observedAgentLaunch = true;
    if (native && completed && (name === 'wait' || name === 'wait_agent') && receivers.length === 1) observedNativeWait = true;
    if (!native) unexpectedCalls++;
    toolEvents.push({ type: item.type, name, status: safeName(item.status), completed, receivers });
  }
  return { eventCounts, toolEvents, observedAgentLaunch, observedNativeWait, observedReceiverCount: aliases.size, unexpectedCalls };
}

function failureKind(stdout, stderr) {
  const combined = stdout + '\n' + stderr;
  if (/rate.?limit|quota exceeded|too many requests/i.test(combined)) return 'rate-limited';
  if (/model.*(unavailable|unsupported|not found)|service unavailable|capacity|overloaded|cannot be used/i.test(combined)) return 'provider-unavailable';
  return 'host-failed';
}

export async function runHost({ exe, parent, model, input, schema, timeoutMs, native }) {
  const directory = await mkdtemp(join(parent, 'session-'));
  const answerPath = join(directory, 'answer.json');
  const schemaPath = join(directory, 'schema.json');
  await writeFile(schemaPath, JSON.stringify(schema));
  const options = ['exec', '--ignore-user-config', '--ignore-rules', '--ephemeral', '--skip-git-repo-check', '--json',
    '--sandbox', 'read-only', '--model', model, '-c', 'model_reasoning_effort="low"', '-c', 'model_provider="openai"',
    '-c', 'approval_policy="never"', '-c', 'web_search="disabled"', '-c', 'project_doc_max_bytes=0',
    ...['shell_tool', 'apps', 'plugins', 'memories', 'hooks', 'multi_agent'].flatMap(feature => ['--disable', feature]),
    native ? '--enable' : '--disable', 'multi_agent_v2',
    ...(native ? ['-c', 'agents.max_threads=2', '-c', 'agents.max_depth=1'] : []),
    '--output-schema', schemaPath, '--output-last-message', answerPath, '-'];
  const start = performance.now();
  const child = spawn(exe, options, { cwd: directory, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  const streams = { stdout: '', stderr: '' };
  const counts = { stdout: 0, stderr: 0 };
  let capExceeded = false;
  let timedOut = false;
  for (const name of Object.keys(streams)) {
    child[name].setEncoding('utf8');
    child[name].on('data', chunk => {
      counts[name] += Buffer.byteLength(chunk, 'utf8');
      if (counts[name] > maxBytes) { capExceeded = true; child.kill('SIGKILL'); return; }
      streams[name] += chunk;
    });
  }
  const closed = once(child, 'close');
  child.stdin.on('error', () => {});
  child.stdin.end(input);
  const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, timeoutMs);
  let exitCode;
  let signal;
  try { [exitCode, signal] = await closed; }
  catch { return { status: 'spawn-failed', wallMs: performance.now() - start }; }
  finally { clearTimeout(timer); }
  const wallMs = performance.now() - start;
  const events = parseEvents(streams.stdout);
  const row = { wallMs, exitCode, signal, streamBytes: counts, stdoutSha256: sha256(streams.stdout),
    requestedModel: model, actualModel: events.map(row => safeName(row.model)).find(Boolean) ?? null,
    usage: await collectHostUsage('codex-exec', streams.stdout.split(/\r?\n/)), ...telemetry(events),
    status: timedOut ? 'timeout' : capExceeded ? 'output-limit' : exitCode === 0 ? 'complete' : failureKind(streams.stdout, streams.stderr) };
  if (row.status !== 'complete') return row;
  try { row.answer = JSON.parse(await readFile(answerPath, 'utf8')); }
  catch { row.status = 'invalid-answer'; }
  return row;
}
