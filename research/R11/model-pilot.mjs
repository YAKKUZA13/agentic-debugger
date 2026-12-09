import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { Server } from '@modelcontextprotocol/server';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { ArtifactStore } from '../../packages/server/src/storage/store.mjs';
import { withLocalMcp } from '../../skills/mcp-client.mjs';
import { collectHostUsage } from '../AD-12/host-usage.mjs';
import { makeAttempt, plan } from '../C34/run.mjs';

const scriptPath = fileURLToPath(import.meta.url);
const root = resolve(import.meta.dirname, '..', '..');
const server = join(root, 'packages/server/dist/cli.mjs');
const execute = promisify(execFile);
const digest = value => createHash('sha256').update(value).digest('hex');
const timeout = 75000;
const toolOnly = ['debug_compare', 'debug_status', 'debug_verify', 'debug_inspect'];
const workflowTool = 'run_registered_verification';
const verdicts = ['pass', 'fail', 'inconclusive'];
const schema = {
  type: 'object', additionalProperties: false,
  properties: {
    acceptance: { type: 'string', enum: verdicts },
    longTask: { type: 'string', enum: verdicts },
    networkRelativeDelta: { type: 'number' },
    verificationId: { type: 'string' },
    networkArtifactIds: { type: 'array', items: { type: 'string' } },
  },
  required: ['acceptance', 'longTask', 'networkRelativeDelta', 'verificationId', 'networkArtifactIds'],
};

async function bridge(input, store) {
  const local = new Server({ name: 'r11-script-fixture', version: '1.0.0' }, { capabilities: { tools: {} } });
  local.setRequestHandler('tools/list', () => ({ tools: [{
    name: workflowTool, description: 'Run the registered verification skill on this fixed prepared fixture.',
    inputSchema: { type: 'object', additionalProperties: false },
  }] }));
  let invoked = false;
  local.setRequestHandler('tools/call', async ({ params }) => {
    if (invoked || params.name !== workflowTool || Object.keys(params.arguments ?? {}).length) {
      return { isError: true, content: [{ type: 'text', text: 'Expected one fixed verification call with no arguments.' }] };
    }
    invoked = true;
    try {
      const { stdout } = await execute(process.execPath, [join(root, 'skills/run.mjs'), 'regression-verification',
        '--input', input, '--store', store], { cwd: root, timeout: 10000, maxBuffer: 128 * 1024, windowsHide: true });
      const result = JSON.parse(stdout);
      assert.equal(result.status, 'complete');
      const { verificationId, verdict } = result;
      return { structuredContent: result, content: [{ type: 'text', text: JSON.stringify({ verificationId, verdict }) }] };
    } catch {
      return { isError: true, content: [{ type: 'text', text: 'Verification script failed.' }] };
    }
  });
  await local.connect(new StdioServerTransport());
}

async function prepare(directory, currentNetworkMs = 98) {
  const storeDir = join(directory, 'store');
  const inputPath = join(directory, 'input.json');
  const { result: registration } = await withLocalMcp({ server, store: storeDir }, async api => {
    const job = await api.job('debug_criteria', { plan: plan(), requestId: 'register-r11-hosted' }, 5000);
    assert.equal(job.state, 'succeeded');
    return job.result;
  });
  const store = await ArtifactStore.open(storeDir);
  const input = { criteriaRef: registration.criteriaId };
  try {
    input.baselineRunIds = [await makeAttempt(store, registration, 'baseline', 100)];
    input.currentRunIds = [await makeAttempt(store, registration, 'current', currentNetworkMs)];
  } finally { await store.close(); }
  await writeFile(inputPath, JSON.stringify(input));
  const initialAudit = await stat(join(storeDir, 'audit.current.ndjson'));
  return { input, inputPath, storeDir, initialAudit, criteriaHash: registration.criteriaHash };
}

function route(arm, fixture) {
  return arm === 'text-only'
    ? { args: [server, '--offline', '--store-dir', fixture.storeDir], tools: toolOnly }
    : { args: [scriptPath, '--bridge', fixture.inputPath, fixture.storeDir], tools: [workflowTool] };
}

async function offline(arm, fixture) {
  if (arm === 'text-only') {
    const { result: verdict, stats } = await withLocalMcp({ server, store: fixture.storeDir }, async api => {
      const compared = await api.job('debug_compare', fixture.input, 5000);
      assert.equal(compared.state, 'succeeded');
      const verified = await api.job('debug_verify',
        { comparisonId: compared.result.comparisonId, criteriaRef: fixture.input.criteriaRef }, 5000);
      assert.equal(verified.state, 'succeeded');
      const { verificationId } = verified.result;
      const { verification } = await api.call('debug_inspect',
        { runId: fixture.input.baselineRunIds[0], refId: verificationId, detail: 'evidence' });
      return { verificationId, ...verification };
    });
    return { verificationId: verdict.verificationId, checks: verdict.checks, acceptance: verdict.acceptanceStatus, transport: stats };
  }
  const client = new Client({ name: 'r11-offline-probe', version: '1.0.0' });
  const transport = new StdioClientTransport({ command: process.execPath, args: route(arm, fixture).args,
    cwd: root, stderr: 'ignore' });
  try {
    await client.connect(transport, { timeout: 5000 });
    const { tools } = await client.listTools(undefined, { timeout: 5000 });
    assert.deepEqual(tools.map(tool => tool.name), [workflowTool]);
    const response = await client.callTool({ name: workflowTool, arguments: {} }, { timeout: 12000 });
    assert.equal(response.isError, undefined);
    const denied = await client.callTool({ name: workflowTool, arguments: {} }, { timeout: 3000 });
    assert.equal(denied.isError, true);
    const { verificationId, verdict, transport: stats } = response.structuredContent;
    return { verificationId, acceptance: verdict.acceptanceStatus, checks: verdict.checks, transport: stats, repeatedCallRejected: true };
  } finally { await client.close(); }
}

function prompt(arm, input) {
  const task = 'Determine the authoritative acceptance of this preregistered synthetic offline verification. ' +
    'Return the acceptance status, long-task criterion status, signed network relative delta as a ratio, saved verification ID, ' +
    'and the distinct network check evidence artifact IDs. Use the existing criteria as given.';
  const procedure = arm === 'text-only'
    ? 'Call debug_compare with the selection below. Poll debug_status until the job succeeds. ' +
      'Call debug_verify with the comparison ID and criteriaRef, then poll debug_status until that job succeeds. ' +
      'Finally call debug_inspect with runId set to the baseline ID, refId set to the verification ID, and detail set to evidence.'
    : 'Call run_registered_verification once with no arguments. Use its saved verification ID and returned verdict.';
  return [task, procedure, JSON.stringify(input)].join('\n\n') + '\n';
}

function eventsFrom(stdout) {
  return stdout.split(/\r?\n/).flatMap(line => {
    try { return [JSON.parse(line)]; } catch { return []; }
  });
}

function extractCalls(events) {
  return events.filter(event => event.type === 'item.completed' && event.item?.type === 'mcp_tool_call').map(({ item }) => ({
    tool: typeof item.tool === 'string' && /^[a-z0-9_]+$/.test(item.tool) ? item.tool : 'other',
    completed: item.status === 'completed' && !item.error,
  }));
}

async function serverEvidence({ storeDir, initialAudit }, verificationId) {
  const path = join(storeDir, 'audit.current.ndjson');
  const current = await stat(path).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  // Exclude fixture registration. An unexpected rotation makes this short trial ungradable.
  const continuous = current && current.ino === initialAudit.ino && current.dev === initialAudit.dev && current.size >= initialAudit.size;
  const raw = continuous ? (await readFile(path)).subarray(initialAudit.size).toString('utf8') : '';
  const events = raw.trim() ? raw.trim().split('\n').map(line => JSON.parse(line)) : [];
  const starts = events.filter(event => event.type === 'start');
  const finishes = new Map(events.filter(event => event.type === 'finish').map(event => [event.id, event]));
  const requests = starts.filter(event => event.kind === 'request' && toolOnly.includes(event.name)).map(start => ({
    tool: start.name, inputBytes: start.inputBytes ?? null,
    outputBytes: finishes.get(start.id)?.outputBytes ?? null,
    outcome: finishes.get(start.id)?.outcome ?? null,
  }));
  const compareRequests = starts.filter(event => event.kind === 'request' && event.name === 'debug_compare');
  const verifyRequests = starts.filter(event => event.kind === 'request' && event.name === 'debug_verify');
  const completedJob = (name, parents, refName, refValue) => starts.some(start => {
    const finish = finishes.get(start.id);
    return start.kind === 'job' && start.name === name && finish?.outcome === 'ok'
      && finish.refs?.[refName] === refValue && parents.some(parent =>
        start.parentId === parent.id && finishes.get(parent.id)?.refs?.jobId === start.refs?.jobId);
  });
  const verified = verificationId && events.find(event => event.kind === 'job' && event.name === 'debug_verify'
    && event.type === 'finish' && event.refs?.verificationId === verificationId);
  return {
    requests,
    discovered: starts.some(start => start.name === 'tools/list' && finishes.get(start.id)?.outcome === 'ok'),
    auditSha256: raw ? digest(raw) : null,
    savedChain: Boolean(verified?.refs?.comparisonId
      && completedJob('debug_compare', compareRequests, 'comparisonId', verified.refs.comparisonId)
      && completedJob('debug_verify', verifyRequests, 'verificationId', verificationId)
      && starts.some(start => start.name === 'debug_inspect' && start.refs?.refId === verificationId
        && finishes.get(start.id)?.outcome === 'ok')),
  };
}

function toolSequence(calls) {
  return calls.map(call => call.tool).filter((tool, i, sequence) => i === 0 || tool !== sequence[i - 1]).join();
}

const publicSequence = ['debug_compare', 'debug_status', 'debug_verify', 'debug_status', 'debug_inspect'].join();

async function grade(answer, fixture, arm, calls, audit, oracle = { acceptance: 'fail', network: -0.02 }) {
  if (!answer || typeof answer.verificationId !== 'string' || !/^verification-[a-f0-9]{64}$/.test(answer.verificationId)) {
    return { passed: false, reason: 'Missing valid saved verification ID' };
  }
  const store = await ArtifactStore.open(fixture.storeDir, { readOnly: true });
  let saved;
  let artifacts;
  try {
    saved = await store.getVerification(answer.verificationId).catch(() => null);
    artifacts = await Promise.all([...fixture.input.baselineRunIds, ...fixture.input.currentRunIds].map(id => store.getEvidence(id)));
  } finally { await store.close(); }
  if (!saved) return { passed: false, reason: 'Verification ID did not resolve in this arm store' };
  const network = saved.checks.find(item => item.criterionId === 'network-decrease');
  if (!network) return { passed: false, reason: 'Saved verification omitted the network check' };
  const longTask = saved.checks.find(item => item.criterionId === 'task-bound');
  const expectedEvidence = [...new Set(network.evidenceRefs.map(ref => ref.artifactId))].sort();
  const modelRoute = calls === null ? null
    : toolSequence(calls) === (arm === 'text-only' ? publicSequence : workflowTool) && calls.every(call => call.completed);
  const checks = {
    server: audit.savedChain && toolSequence(audit.requests) === publicSequence
      && audit.requests.every(request => ['accepted', 'ok'].includes(request.outcome)),
    registration: saved.criteriaId === fixture.input.criteriaRef && saved.criteriaHash === fixture.criteriaHash
      && [...saved.runIds].sort().join() === [...fixture.input.baselineRunIds, ...fixture.input.currentRunIds].sort().join(),
    acceptance: answer.acceptance === saved.acceptanceStatus && saved.acceptanceStatus === oracle.acceptance,
    longTask: answer.longTask === longTask?.status && longTask?.status === 'inconclusive',
    network: answer.networkRelativeDelta === network.observed && network.observed === oracle.network,
    evidence: expectedEvidence.length === 2 && Array.isArray(answer.networkArtifactIds)
      && [...answer.networkArtifactIds].sort().join() === expectedEvidence.join()
      && network.evidenceRefs.every(ref => artifacts.some(artifact => artifact.artifactId === ref.artifactId
        && artifact.observations.some(observation => observation.id === ref.observationId))),
  };
  return { passed: modelRoute !== false && Object.values(checks).every(Boolean), modelRoute, checks, authoritative: {
    acceptance: saved.acceptanceStatus, longTask: longTask?.status, network: network.observed, networkArtifactIds: expectedEvidence,
  } };
}

async function hosted(codex, model, arm, fixture, directory, recording) {
  const config = route(arm, fixture);
  const answerPath = join(directory, 'answer.json');
  const schemaPath = join(directory, 'schema.json');
  const promptText = prompt(arm, fixture.input);
  const input = recording
    ? promptText + '\nReturn only one JSON object with keys acceptance, longTask, networkRelativeDelta, verificationId, networkArtifactIds.'
    : promptText;
  await writeFile(schemaPath, JSON.stringify(schema));
  const options = ['exec', '--ignore-user-config', '--ignore-rules', '--skip-git-repo-check', '--json',
    ...(recording ? ['-c', `projects.${JSON.stringify(directory)}.trust_level="trusted"`] : ['--ephemeral']),
    '--sandbox', recording ? 'workspace-write' : 'read-only', '--model', model, '-c', 'model_reasoning_effort="low"', '-c', 'model_provider="openai"',
    '-c', 'approval_policy="never"', '-c', 'web_search="disabled"', '-c', 'project_doc_max_bytes=0',
    ...['shell_tool', 'apps', 'plugins', 'memories', 'hooks', 'multi_agent', 'multi_agent_v2', 'code_mode']
      .flatMap(feature => ['--disable', feature]),
    ...Object.entries({ command: process.execPath, args: config.args, cwd: root, enabled_tools: config.tools, required: true,
      startup_timeout_sec: 8, tool_timeout_sec: 12 }).flatMap(([key, value]) => ['-c', 'mcp_servers.r11.' + key + '=' + JSON.stringify(value)]),
    ...(recording ? config.tools.flatMap(tool => ['-c', `mcp_servers.r11.tools.${tool}.approval_mode="approve"`]) : []),
    ...(recording ? [] : ['--output-schema', schemaPath]), '--output-last-message', answerPath, '-'];
  const start = performance.now();
  const result = await new Promise(resolveTrial => {
    const child = execFile(codex, options, { cwd: directory, timeout, maxBuffer: 1024 * 1024, windowsHide: true },
      (error, stdout, stderr) => resolveTrial({ error, stdout, stderr }));
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
  const wallMs = performance.now() - start;
  const { error, stdout, stderr } = result;
  const events = eventsFrom(stdout);
  const calls = extractCalls(events);
  const candidate = await readFile(answerPath, 'utf8').then(text => JSON.parse(recording
    ? text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '') : text)).catch(() => null);
  const answer = candidate && {
    acceptance: verdicts.includes(candidate.acceptance) ? candidate.acceptance : null,
    longTask: verdicts.includes(candidate.longTask) ? candidate.longTask : null,
    networkRelativeDelta: Number.isFinite(candidate.networkRelativeDelta) ? candidate.networkRelativeDelta : null,
    verificationId: /^verification-[a-f0-9]{64}$/.test(candidate.verificationId) ? candidate.verificationId : null,
    networkArtifactIds: Array.isArray(candidate.networkArtifactIds) && candidate.networkArtifactIds.length <= 8
      && candidate.networkArtifactIds.every(id => /^artifact-[a-f0-9]{64}$/.test(id)) ? candidate.networkArtifactIds : null,
  };
  const forbidden = events.some(event => ['command_execution', 'web_search', 'file_change', 'collab_tool_call'].includes(event.item?.type));
  const row = {
    arm, status: error?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ? 'output-limit'
      : error?.killed ? 'timeout' : error ? 'failed' : 'complete', wallMs,
    errorCode: error?.code ?? null, signal: error?.signal ?? null,
    errorEvents: events.filter(event => ['error', 'turn.failed'].includes(event.type)).map(event => event.type),
    stderrFlags: { mcpStartupFailure: /mcp startup.*(?:fail|error)|failed to start.*mcp/is.test(stderr),
      authenticationFailure: /401|unauthorized|authentication failed|not logged in/i.test(stderr),
      unsupportedModel: /model.+(?:unavailable|unsupported|not supported)/i.test(stderr) },
    promptSha256: digest(input), promptBytes: Buffer.byteLength(input), rawOutputSha256: { stdout: digest(stdout), stderr: digest(stderr) },
    actualModel: events.map(event => event.model).find(value => typeof value === 'string' && /^[-\w.]+$/.test(value)) ?? null,
    calls, forbiddenToolObserved: forbidden, answer,
    usage: await collectHostUsage('codex-exec', stdout.split(/\r?\n/)),
  };
  row.server = await serverEvidence(fixture, answer?.verificationId);
  if (row.status === 'complete' && !forbidden) row.grade = await grade(answer, fixture, arm, calls, row.server, recording?.oracle);
  if (recording) {
    row.threadId = events.find(event => event.type === 'thread.started')?.thread_id ?? null;
    const usageEvents = events.filter(event => event.type === 'turn.completed' && event.usage);
    await writeFile(join(directory, 'codex-exec-usage.ndjson'), usageEvents.map(event => JSON.stringify(event)).join('\n') + '\n');
    const failures = events.filter(event => event.item?.type === 'mcp_tool_call' && event.item.error)
      .map(event => JSON.stringify(event.item.error)).join(' ');
    row.dispatchFlags = { permission: /permission|approval|denied|sandbox|trust/i.test(failures), missing: /not found|unknown tool/i.test(failures),
      timeout: /timed out|deadline/i.test(failures), connection: /connection|closed|broken pipe/i.test(failures) };
  }
  return row;
}

async function main() {
  const { values } = parseArgs({ options: { codex: { type: 'string' }, model: { type: 'string', default: 'gpt-6.2-sol' },
    out: { type: 'string', default: 'artifacts/R11-model' } } });
  assert(/^[a-zA-Z0-9._-]+$/.test(values.model));
  const output = resolve(values.out);
  await mkdir(output, { recursive: true });
  const directory = await mkdtemp(join(output, 'run-'));
  const outputPath = join(directory, 'result.json');
  const files = ['research/R11/model-pilot.mjs', 'research/R11/model-protocol.md', 'skills/run.mjs', 'skills/workflows.mjs',
    'skills/mcp-client.mjs', 'research/C34/run.mjs', 'packages/server/dist/cli.mjs'];
  const fingerprints = await Promise.all(files.map(async file => [file, digest(await readFile(join(root, file)))]));
  const result = {
    schemaVersion: 2, method: 'Exploratory paired model trial on synthetic offline C34 registered verification', planSha256: digest(JSON.stringify(plan())),
    revision: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim(),
    sourceSha256: Object.fromEntries(fingerprints),
    environment: { os: process.platform, arch: process.arch, node: process.version },
    host: values.codex ? execFileSync(values.codex, ['--version'], { encoding: 'utf8', timeout: 5000 }).trim() : null,
    requestedModel: values.model, effort: 'low', timeoutMs: timeout, startedAt: new Date().toISOString(),
    mode: values.codex ? 'hosted' : 'offline-contract-probe', status: 'running', trials: [],
  };
  const persist = () => writeFile(outputPath, JSON.stringify(result, null, 2) + '\n');
  await persist();
  try {
    for (const arm of ['text-only', 'script-first']) {
      const trialDir = await mkdtemp(join(directory, arm + '-'));
      const fixture = await prepare(trialDir);
      const outcome = values.codex ? await hosted(values.codex, values.model, arm, fixture, trialDir)
        : await offline(arm, fixture);
      if (!values.codex) {
        const network = outcome.checks.find(check => check.criterionId === 'network-decrease');
        outcome.server = await serverEvidence(fixture, outcome.verificationId);
        outcome.grade = await grade({
          ...outcome,
          longTask: outcome.checks.find(check => check.criterionId === 'task-bound')?.status,
          networkRelativeDelta: network?.observed,
          networkArtifactIds: [...new Set(network?.evidenceRefs.map(ref => ref.artifactId))],
        }, fixture, arm, null, outcome.server);
        outcome.usage = null;
      }
      result.trials.push({ arm, criteriaHash: fixture.criteriaHash, selection: fixture.input, ...outcome });
      await persist();
    }
    const [text, script] = result.trials;
    assert.equal(text.criteriaHash, script.criteriaHash);
    assert.notEqual(text.selection.criteriaRef, script.selection.criteriaRef);
    result.status = values.codex
      ? result.trials.every(trial => trial.grade?.passed && trial.usage.status === 'available') ? 'paired-pilot-complete' : 'paired-pilot-incomplete'
      : result.trials.every(trial => trial.grade.passed) ? 'contract-probe-pass' : 'contract-probe-fail';
    if (result.status === 'contract-probe-fail') process.exitCode = 1;
  } catch (error) {
    result.status = 'runner-error';
    result.failure = { name: error.name, code: error.code ?? null };
    process.exitCode = 1;
  } finally {
    await persist();
    console.log(outputPath);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === scriptPath) {
  if (process.argv[2] === '--bridge') await bridge(process.argv[3], process.argv[4]);
  else await main();
}

export { grade, hosted, prepare, prompt, route, serverEvidence };
