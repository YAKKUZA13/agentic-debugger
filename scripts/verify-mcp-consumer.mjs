import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { workflowNames } from '../skills/workflows.mjs';
import { verifyInstalledWorkflows } from './verify-installed-workflows.mjs';
import { serveDemo } from './serve.mjs';

const npmCli = process.env.npm_execpath;
assert.ok(npmCli, 'Run with npm run verify:mcp');
const root = resolve(import.meta.dirname, '..');
const artifacts = join(root, 'artifacts', 'mcp-consumer');
const workspace = '@yakkuza13/agentic-debugger';
const chrome = process.env.AGENTIC_DEBUGGER_CHROME;
const perfetto = process.env.AGENTIC_DEBUGGER_PERFETTO;
const supplied = process.env.AGENTIC_DEBUGGER_ARCHIVE;
const handshakeOnly = process.argv.includes('--handshake-only');
const quick = process.argv.includes('--quick');
const expectedBytes = 32 * 1024;
assert.ok(chrome || handshakeOnly, 'Set AGENTIC_DEBUGGER_CHROME or use --handshake-only');
await mkdir(artifacts, { recursive: true });

function node(args, cwd = root, expectedExit = 0) {
  const result = spawnSync(process.execPath, args, { cwd, encoding: 'utf8', windowsHide: true, timeout: 180_000 });
  assert.ifError(result.error);
  assert.equal(result.status, expectedExit, `${result.stdout}\n${result.stderr}`);
  return result.stdout.trim();
}

function ownedInventory(store, serverPid, observed) {
  if (process.platform === 'win32') {
    const powershell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const scan = spawnSync(powershell, ['-NoProfile', '-NonInteractive', '-Command',
      '$pattern = [regex]::Escape($env:AGENTIC_TEST_STORE); Get-CimInstance -ClassName Win32_Process | Where-Object { $_.CommandLine -match $pattern } | ForEach-Object { if ($_.CommandLine -match "chrome-devtools-mcp[.]js") { "devtools" } elseif ($_.Name -match "chrome") { "chrome" } elseif ($_.Name -match "trace_processor") { "perfetto" } }'],
    { windowsHide: true, encoding: 'utf8', env: { ...process.env, AGENTIC_TEST_STORE: store }, timeout: 15_000 });
    assert.ifError(scan.error);
    assert.equal(scan.status, 0, scan.stderr);
    return scan.stdout.trim().split(/\r?\n/).filter(Boolean);
  }
  const scan = spawnSync('ps', ['-axww', '-o', 'pid=,ppid=,stat=,args='], { encoding: 'utf8', timeout: 15_000 });
  assert.ifError(scan.error);
  assert.equal(scan.status, 0);
  const processes = new Map();
  for (const row of scan.stdout.split(/\r?\n/)) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.+)$/.exec(row);
    if (!match) continue;
    const [, pid, parent, state, args] = match;
    if (!state.startsWith('Z')) processes.set(Number(pid), { parent: Number(parent), args });
  }
  function hasOwnedAncestor(parent) {
    for (let depth = 0; parent > 1 && depth < 64; depth++) {
      if (parent === serverPid) return true;
      parent = processes.get(parent)?.parent;
    }
    return false;
  }
  return [...processes].flatMap(([pid, { parent, args }]) => {
    const executable = basename(args.split(/\s+/, 1)[0]);
    let kind;
    // The pinned Linux DevTools process replaces its argv with this title.
    if (executable === 'chrome-devtools-mcp' || args.includes('/chrome-devtools-mcp.js')) kind = 'devtools';
    else if (executable.startsWith('trace_processor')) kind = 'perfetto';
    else if (/^(chrome|chromium)(?:$|[-_])/.test(executable)) kind = 'chrome';
    if (!kind || !(args.includes(store) || hasOwnedAncestor(parent) || observed.get(pid) === args)) return [];
    observed.set(pid, args);
    return [kind];
  });
}

function archiveFiles(path) {
  const contents = spawnSync('tar', ['-tzf', path], { encoding: 'utf8', windowsHide: true, timeout: 10000 });
  assert.ifError(contents.error);
  assert.equal(contents.status, 0, contents.stderr);
  return contents.stdout.trim().split(/\r?\n/).flatMap(entry => {
    assert.match(entry, /^package\/([A-Za-z0-9._/-]+)?$/);
    assert(!entry.split('/').includes('..'), 'Unexpected parent-relative member in npm archive');
    return entry.endsWith('/') ? [] : [entry.slice('package/'.length)];
  });
}

const [pack] = supplied ? [] : JSON.parse(node([npmCli, 'pack', '--workspace', workspace, '--json', '--pack-destination', artifacts]));
const archive = supplied ? resolve(supplied) : join(artifacts, pack.filename);
const files = supplied ? archiveFiles(archive) : pack.files.map(entry => entry.path);
for (const required of ['LICENSE', 'NOTICE', 'README.md', 'package.json', 'dist/cli.mjs', 'dist/evidence/evidence-v1.schema.json', 'dist/skills/run.mjs', 'dist/skills/manifest.json', 'dist/dependency-pins.json']) assert.ok(files.includes(required), `Archive is missing ${required}`);
const packageAssets = new Set([
  'LICENSE', 'NOTICE', 'README.md', 'package.json', 'dist/dependency-pins.json', 'dist/skills/manifest.json',
  'dist/evidence/evidence-v1.schema.json', 'dist/evidence/legacy-v1.schema.json', 'dist/evidence/measurement-v1.schema.json',
  ...workflowNames.map(name => `dist/skills/${name}/SKILL.md`),
]);
const unexpected = files.filter(file => !packageAssets.has(file) && !/^dist\/(?:[a-z][a-z0-9-]*\/)*[a-z][a-z0-9-]*\.mjs$/.test(file));
assert.deepEqual(unexpected, [], 'Archive contains files outside the runtime and documentation allowlist');
const archivedBytes = await readFile(archive);
const digest = createHash('sha256').update(archivedBytes).digest('hex');
const integrity = `sha512-${createHash('sha512').update(archivedBytes).digest('base64')}`;
if (pack) assert.equal(pack.integrity, integrity);
const temp = await realpath(tmpdir());
const consumer = await mkdtemp(join(temp, 'agentic-mcp-consumer-'));
const storeDir = join(consumer, 'Private Diagnostic Store');
const observedProcesses = new Map();
let client;
let site;
let serverPid;
const inventory = () => ownedInventory(storeDir, serverPid, observedProcesses);

try {
  const archiveRef = 'file:' + archive.replaceAll('\\', '/');
  const app = { name: 'mcp-consumer', type: 'module', private: true, dependencies: { [workspace]: archiveRef } };
  await writeFile(join(consumer, 'package.json'), JSON.stringify(app) + '\n');
  // The checkout pins the transitive graph for newly packed and supplied copies of its archive.
  const lock = JSON.parse(await readFile(join(root, 'package-lock.json'), 'utf8'));
  const server = lock.packages['packages/server'];
  const packages = { '': app };
  for (const [path, entry] of Object.entries(lock.packages)) {
    if (path === 'node_modules/' + workspace || !path.includes('node_modules/') || entry.dev) continue;
    packages[path.replace(/^packages\/server\/node_modules\//, `node_modules/${workspace}/node_modules/`)] = entry;
  }
  const { devDependencies, ...runtime } = server;
  packages['node_modules/' + workspace] = { ...runtime, resolved: archiveRef, integrity };
  await writeFile(join(consumer, 'package-lock.json'), JSON.stringify({
    name: app.name, lockfileVersion: lock.lockfileVersion, requires: true, packages,
  }) + '\n');
  node([npmCli, 'ci', '--no-audit', '--no-fund', '--ignore-scripts', '--omit=dev', '--offline'], consumer);
  const packageRoot = join(consumer, 'node_modules', ...workspace.split('/'));
  const manifest = JSON.parse(await readFile(join(packageRoot, 'package.json'), 'utf8'));
  assert.equal(manifest.version, server.version);
  assert.deepEqual(manifest.dependencies, server.dependencies);
  const cli = join(packageRoot, manifest.bin['agentic-debugger']);
  const chromeForTool = handshakeOnly ? join(consumer, 'missing chrome') : chrome;
  assert.equal(node([npmCli, 'exec', '--offline', '--', 'agentic-debugger', '--version'], consumer), manifest.version);
  const skills = JSON.parse(node([cli, 'skills'], consumer));
  assert.equal(skills.version, manifest.version);
  assert.equal(skills.runner, join(packageRoot, 'dist', 'skills', 'run.mjs'));
  assert.equal(skills.workflows.length, 4);
  for (const name of skills.workflows) assert.ok(files.includes(`dist/skills/${name}/SKILL.md`));
  const doctorStore = join(consumer, 'Doctor Probe Store');
  const doctor = JSON.parse(node([cli, 'doctor', '--offline', '--probe-mcp', '--store-dir', doctorStore,
    ...(chromeForTool ? ['--chrome-path', chromeForTool] : []), ...(perfetto ? ['--perfetto-path', perfetto] : [])], consumer));
  assert.match(doctor.node, /^v24\./);
  assert.equal(doctor.version, manifest.version);
  assert.equal(doctor.store, 'writable');
  assert.equal(doctor.hostSession.status, 'unknown');
  assert.equal(doctor.localMcp.status, 'available');
  assert.deepEqual(doctor.skills, skills);
  assert.deepEqual(Object.keys(doctor.dependencyArchivePins).sort(), Object.keys(manifest.dependencies).sort());
  for (const [name, pin] of Object.entries(doctor.dependencyArchivePins)) {
    assert.equal(pin.version, manifest.dependencies[name]);
    assert.match(pin.integrity, /^sha512-/);
  }
  const imports = join(consumer, 'client.mjs');
  await writeFile(imports, `export { Client } from '@modelcontextprotocol/client';\nexport { StdioClientTransport } from '@modelcontextprotocol/client/stdio';\n`);
  const { Client, StdioClientTransport } = await import(pathToFileURL(imports));
  const clientErrors = [];

  async function connect(extra = [], store = storeDir) {
    const active = new Client({ name: 'agentic-debugger-packing-consumer', version: '1.0.0' });
    active.onerror = error => clientErrors.push(error);
    const transport = new StdioClientTransport({ command: process.execPath, args: [cli, '--offline', '--store-dir', store, ...extra], cwd: consumer, stderr: 'inherit' });
    await active.connect(transport);
    assert(Number.isInteger(transport.pid) && transport.pid > 0);
    serverPid = transport.pid;
    return active;
  }

  const sdkRequests = [];
  let attestedBuildId;
  if (!handshakeOnly) site = await serveDemo({ onSdkRequest: file => sdkRequests.push(file), getBuildId: () => attestedBuildId });
  client = await connect([
    '--chrome-path', chromeForTool,
    ...(perfetto ? ['--perfetto-path', perfetto] : []),
    ...(site ? ['--trust-build-origin', site.origin] : []),
  ]);
  const { tools } = await client.listTools();
  assert.equal(client.getServerVersion()?.version, manifest.version);
  const { resources } = await client.listResources();
  assert.deepEqual(doctor.localMcp.tools, tools);
  assert.deepEqual(doctor.localMcp.resources, resources);
  assert.deepEqual(tools.map(tool => tool.name).sort(), [
    'debug_app', 'debug_campaign', 'debug_cancel', 'debug_capabilities', 'debug_close', 'debug_compare', 'debug_connect', 'debug_criteria', 'debug_diagnose', 'debug_export',
    'debug_import_attestation', 'debug_inspect', 'debug_memory', 'debug_page', 'debug_plan', 'debug_query', 'debug_record', 'debug_replay', 'debug_research',
    'debug_status', 'debug_verify',
  ]);
  assert.deepEqual(resources.map(resource => resource.uri).sort(), ['debug://capabilities', 'debug://guide', 'debug://index', 'debug://usage']);
  const measurements = { acceptanceMs: [], idleStatusMs: [], captureStatusMs: [], maxToolResultBytes: 0 };

  async function call(name, args = {}, expectedError) {
    const result = await client.callTool({ name, arguments: args });
    const bytes = Buffer.byteLength(JSON.stringify(result));
    assert.ok(bytes <= expectedBytes, `${name} exceeded ${expectedBytes} bytes`);
    measurements.maxToolResultBytes = Math.max(bytes, measurements.maxToolResultBytes);
    const output = result.structuredContent;
    assert.ok(output, `${name} did not return structured content`);
    if (expectedError) assert.equal(output.error?.code, expectedError, JSON.stringify(output));
    else assert.notEqual(result.isError, true, `${name} reported ${JSON.stringify(output)}`);
    return output;
  }

  async function accepted(name, args) {
    const start = performance.now();
    const result = await call(name, args);
    measurements.acceptanceMs.push(performance.now() - start);
    assert.equal(result.accepted, true);
    return result.jobId;
  }

  async function wait(jobId, states = ['succeeded']) {
    for (let attempt = 0; attempt < 1200; attempt++) {
      const state = await call('debug_status', { jobId });
      if (state.terminal) {
        assert.ok(states.includes(state.state), JSON.stringify(state));
        return state;
      }
      await delay(250);
    }
    assert.fail(`Timed out polling ${jobId}`);
  }

  const capabilities = await call('debug_capabilities');
  await call('debug_connect', { url: 'https://unauthorized.example.invalid/' }, 'TARGET_NOT_ALLOWED');
  await call('debug_record', { sessionId: 'invalid', scenario: {} }, 'INVALID_ARGUMENT');
  assert.equal(capabilities.version, manifest.version);
  const result = { archive: { file: basename(archive), integrity, sha256: digest, bytes: archivedBytes.length, files }, doctor, capabilities, cases: {}, measurements };
  if (handshakeOnly) {
    assert.equal(capabilities.backends.chrome.status, 'missing');
    const unavailable = await wait(await accepted('debug_connect', { url: 'http://127.0.0.1:4173/' }), ['failed']);
    assert.equal(unavailable.error.code, 'DEPENDENCY_MISSING');
    assert.deepEqual(clientErrors, []);
  } else {
    const url = `${site.origin}/`;
    const connectArgs = { url, revision: 'catalog-baseline', requestId: 'fresh-connection' };
    const connectId = await accepted('debug_connect', connectArgs);
    let { result: { sessionId } } = await wait(connectId);
    assert.equal((await call('debug_connect', connectArgs)).jobId, connectId);
    await call('debug_connect', { ...connectArgs, revision: 'different' }, 'CONFLICT');
    const page = await call('debug_page', { sessionId });
    assert.ok(page.rows.some(row => row.tag === 'input' && row.type === 'search'));
    assert.ok(page.rows.some(row => row.tag === 'button'));

    const scenario = fixture => ({
      schemaVersion: 1, name: 'catalog-search', startUrl: fixture ? `${url}?fixture=${fixture}` : url,
      steps: [
        { id: 'fill', action: 'fill', locator: { css: '#items-query' }, value: 'bracket' },
        { id: 'search', action: 'click', locator: { role: 'button', name: 'Search' } },
        { id: 'ready', action: 'waitFor', condition: { kind: 'textVisible', text: '2 stocked parts' } },
      ],
      assertions: [{ id: 'result', kind: 'textVisible', text: 'Corner bracket' }, { id: 'error-free', kind: 'noPageErrors' }],
      measurement: { settleMs: 200 },
    });

    async function record(input, expectedAssertions = input.assertions.map(() => 'pass'), targetSession = sessionId, capture = 'standard') {
      const done = await wait(await accepted('debug_record', { sessionId: targetSession, scenario: input, capture }));
      const runId = done.result.runIds[0];
      const manifestResult = await call('debug_inspect', { runId, refId: runId });
      const manifest = manifestResult.manifest;
      assert.equal(manifest.runId, runId);
      assert.equal(manifest.steps.length, input.steps.length);
      assert.deepEqual(manifest.assertions.map(row => row.status), expectedAssertions);
      assert.ok(manifest.artifacts.some(entry => entry.kind === 'trace'));
      return { runId, manifest, scenarioId: done.result.scenarioId };
    }

    async function diagnose(runId) {
      const analysis = await wait(await accepted('debug_diagnose', { runId }));
      const { reportId } = analysis.result;
      const loaded = await call('debug_inspect', { runId, refId: reportId });
      assert.equal(loaded.report.runId, runId);
      assert.equal(loaded.report.schemaVersion, 1);
      for (const reference of loaded.report.findings.flatMap(item => item.evidence)) {
        const found = await call('debug_inspect', { runId, refId: reference.observationId });
        assert.equal(found.observation.id, reference.observationId);
      }
      return { reportId, report: loaded.report };
    }

    const normal = [];
    for (let index = 0; index < 3; index++) {
      const run = await record(scenario());
      const analyzed = await diagnose(run.runId);
      assert.ok(!analyzed.report.findings.some(finding => finding.ruleId === 'network.slow-request'));
      normal.push({ ...run, ...analyzed });
    }
    result.cases.C01 = normal;
    for (let iteration = 0; iteration < 30; iteration++) {
      const start = performance.now();
      await call('debug_status', { jobId: connectId });
      measurements.idleStatusMs.push(performance.now() - start);
    }

    if (!quick) {
      const assets = ['examples/catalog/index.html', 'examples/catalog/catalog.mjs', 'examples/catalog/styles.css', 'scripts/serve.mjs'];
      const assetHashes = await Promise.all(assets.map(async path => [path, createHash('sha256').update(await readFile(join(root, path))).digest('hex')]));
      async function connectDeployment(revision, slowDelayMs) {
        const assetManifestSha256 = createHash('sha256').update(JSON.stringify({ assetHashes, slowDelayMs })).digest('hex');
        const build = { assetManifestSha256, revision };
        site.setSlowDelay(slowDelayMs);
        attestedBuildId = 'build-' + createHash('sha256').update(JSON.stringify(['owner-http-build-v1', site.origin, build])).digest('hex');
        const connected = await wait(await accepted('debug_connect', { url, build }));
        assert.equal(connected.result.buildId, attestedBuildId);
        return connected.result.sessionId;
      }
      const criteria = { allFunctionalAssertionsPass: true, minSuccessfulRunsPerVariant: 5, metrics: [
        { metricId: 'network.duration.max', operator: 'decreaseByAtLeast', value: 0.30, unit: 'ratio' },
      ] };
      await wait(await accepted('debug_close', { sessionId }));
      sessionId = await connectDeployment('catalog-baseline', 360);
      const slow = await record({ ...scenario('network'), reset: { mode: 'reload', cache: 'cold' } }, undefined, sessionId);
      const diagnostic = await diagnose(slow.runId);
      assert.ok(diagnostic.report.findings.some(finding => finding.ruleId === 'network.slow-request'));
      const query = await call('debug_query', { runId: slow.runId, queryId: 'network.slowest', limit: 1 });
      assert.equal(query.rows.length, 1);
      if (query.nextCursor) {
        const second = await call('debug_query', { runId: slow.runId, queryId: 'network.slowest', limit: 1, cursor: query.nextCursor });
        assert.notDeepEqual(second.rows, query.rows);
        await call('debug_query', { runId: slow.runId, queryId: 'runtime.errors', limit: 1, cursor: query.nextCursor }, 'INVALID_ARGUMENT');
      }
      const before = await wait(await accepted('debug_replay', { sessionId, scenarioId: slow.scenarioId, repetitions: 4 }));
      assert.equal(before.result.runIds.length, 4);
      const baselineRunIds = [slow.runId, ...before.result.runIds];
      const slowDiagnoses = [diagnostic];
      for (const id of baselineRunIds.slice(1, 3)) {
        const analyzed = await diagnose(id);
        assert.ok(analyzed.report.findings.some(finding => finding.ruleId === 'network.slow-request'));
        slowDiagnoses.push(analyzed);
      }
      await wait(await accepted('debug_close', { sessionId }));
      sessionId = await connectDeployment('catalog-intervention', 35);
      const after = await wait(await accepted('debug_replay', { sessionId, scenarioId: slow.scenarioId, repetitions: 5 }));
      assert.equal(after.result.runIds.length, 5);
      const currentRunIds = after.result.runIds;
      const { result: comparison } = await wait(await accepted('debug_compare', { baselineRunIds, currentRunIds, metricIds: ['network.duration.max'] }));
      const inspection = await call('debug_inspect', { runId: slow.runId, refId: comparison.comparisonId });
      assert.equal(inspection.comparison.comparability.status, 'comparable');
      assert.equal(inspection.comparison.counts.baseline.eligibleCompleted, 5);
      assert.equal(inspection.comparison.counts.current.eligibleCompleted, 5);
      assert.equal(inspection.comparison.scenarioHash, slow.manifest.scenarioHash);
      await call('debug_inspect', { runId: normal[0].runId, refId: comparison.comparisonId }, 'ARTIFACT_NOT_FOUND');
      const { result: verification } = await wait(await accepted('debug_verify', {
        comparisonId: comparison.comparisonId, criteria,
        intervention: { description: 'Reduce the fixture response delay from 360 ms to 35 ms', baselineRevision: 'catalog-baseline', currentRevision: 'catalog-intervention' },
      }));
      const verified = (await call('debug_inspect', { runId: slow.runId, refId: verification.verificationId })).verification;
      assert.equal(verification.verdict, 'pass', JSON.stringify(verified.results));
      result.cases.C02 = { ...slow, diagnoses: slowDiagnoses, query };
      result.cases.C12 = { comparison: inspection.comparison, verification: verified };

      await wait(await accepted('debug_close', { sessionId }));
      attestedBuildId = undefined;
      site.setSlowDelay(360);
      const restored = await wait(await accepted('debug_connect', { url, revision: 'catalog-baseline' }));
      sessionId = restored.result.sessionId;
      const renders = [
        ['C03', scenario('render'), ['responsiveness.long-main-task']],
        ['C05', scenario('handler'), ['responsiveness.processing-dominant']],
        ['C10', scenario('mixed'), ['responsiveness.long-main-task', 'network.slow-request']],
      ];
      const http = scenario('http');
      http.steps[2].condition.text = 'Catalog unavailable. Try searching again.';
      http.assertions[0].text = http.steps[2].condition.text;
      renders.push(['C08', http, ['network.http-error']]);
      const runtime = scenario('runtime');
      runtime.steps.pop();
      runtime.assertions[0] = { id: 'result', kind: 'textVisible', text: '2 stocked parts' };
      renders.push(['C07', runtime, ['runtime.page-error'], ['fail', 'fail']]);
      for (const [id, input, findings, outcomes] of renders) {
        const samples = [];
        for (let iteration = 0; iteration < 3; iteration++) {
          const run = await record(input, outcomes);
          const analysis = await diagnose(run.runId);
          const observedRules = analysis.report.findings.map(item => item.ruleId);
          for (const expected of findings) {
            if (!observedRules.includes(expected)) {
              const details = await call('debug_query', { runId: run.runId, queryId: 'timeline.window', limit: 50 });
              await writeFile(join(artifacts, `failed-${id}.json`), `${JSON.stringify({ id, iteration, expected, ...run, ...analysis, details }, null, 2)}\n`);
            }
            assert.ok(observedRules.includes(expected), `${id} run ${iteration + 1} expected ${expected}, observed ${observedRules}`);
          }
          assert.ok(!analysis.report.findings.some(item => item.assessment === 'verified'));
          samples.push({ ...run, ...analysis });
        }
        result.cases[id] = samples;
      }

      const hang = { ...scenario(), steps: [{ id: 'wait', action: 'waitFor', condition: { kind: 'textVisible', text: 'Never appears' }, timeoutMs: 15_000 }] };
      const beforeCancellation = inventory();
      assert.equal(beforeCancellation.filter(name => name === 'devtools').length, 1);
      assert(beforeCancellation.includes('chrome'));
      const pending = await accepted('debug_record', { sessionId, scenario: hang });
      for (let attempt = 0; attempt < 120; attempt++) {
        const phase = await call('debug_status', { jobId: pending });
        if (phase.phase === 'capture') break;
        assert.equal(phase.terminal, false);
        await delay(50);
      }
      for (let iteration = 0; iteration < 30; iteration++) {
        const start = performance.now();
        assert.equal((await call('debug_status', { jobId: pending })).phase, 'capture');
        measurements.captureStatusMs.push(performance.now() - start);
      }
      await delay(850);
      assert.equal((await call('debug_cancel', { jobId: pending })).state, 'cancelling');
      const cancelled = await wait(pending, ['cancelled']);
      assert.equal(cancelled.error.code, 'CANCELLED');
      const afterCancellation = inventory();
      assert.equal(afterCancellation.filter(name => name === 'devtools').length, 1);
      assert.equal(afterCancellation.includes('perfetto'), false);
      const timeout = await wait(await accepted('debug_record', { sessionId, scenario: {
        ...hang, measurement: { maxCaptureMs: 1200, settleMs: 0 },
      } }), ['failed']);
      assert.equal(timeout.error.code, 'TIMEOUT');
      const afterTimeout = inventory();
      assert.equal(afterTimeout.filter(name => name === 'devtools').length, 1);
      assert.equal(afterTimeout.includes('perfetto'), false);
      result.cases.C09 = { cancelled, timeout, nextRun: await record(scenario()), ownedProcesses: { beforeCancellation, afterCancellation, afterTimeout } };

      const privateInput = scenario('privacy');
      privateInput.steps[0].value = 'input-private-canary';
      privateInput.steps[2].condition.text = 'No parts match this search.';
      privateInput.assertions[0].text = privateInput.steps[2].condition.text;
      const privateRun = await record(privateInput);
      const privateReport = await diagnose(privateRun.runId);
      const privateQuery = await call('debug_query', { runId: privateRun.runId, queryId: 'timeline.window', limit: 50 });
      const privatePage = await call('debug_page', { sessionId });
      const bundleJob = await wait(await accepted('debug_export', { runIds: [privateRun.runId] }));
      const sanitizedFile = join(storeDir, 'exports', bundleJob.result.artifactId, `${privateRun.runId}.json`);
      const bundled = await readFile(sanitizedFile, 'utf8');
      assert.doesNotMatch(JSON.stringify([privateReport, privateQuery, privatePage]) + bundled, /(?:input|cookie|query|authorization|body|instruction)-private-canary/);
      result.privacyCanaries = { matched: 0, checked: ['input', 'cookie', 'query', 'authorization', 'body', 'instruction'] };

      const extended = await record(scenario(), undefined, sessionId, 'extended');
      const ambiguous = await wait(await accepted('debug_replay', { sessionId, scenarioId: extended.scenarioId }), ['failed']);
      assert.equal(ambiguous.error.code, 'CONFLICT');
      const extendedReplay = await wait(await accepted('debug_replay', { sessionId, scenarioId: extended.scenarioId, capture: 'extended' }));
      const standardManifest = normal[0].manifest;
      const extendedManifest = (await call('debug_inspect', { runId: extendedReplay.result.runIds[0], refId: extendedReplay.result.runIds[0] })).manifest;
      assert.equal(extendedManifest.scenarioHash, standardManifest.scenarioHash);
      assert.equal(extendedManifest.captureMode, 'extended');
      const crossMode = await wait(await accepted('debug_compare', {
        baselineRunIds: [standardManifest.runId], currentRunIds: [extendedManifest.runId], metricIds: ['scenario.duration.median'],
      }));
      assert.equal(crossMode.result.comparability, 'inconclusive');
      result.captureMode = { ambiguousReplay: ambiguous.error.code, explicitReplay: extendedManifest.captureMode, crossMode: crossMode.result.comparability };
    }

    const exportJob = await wait(await accepted('debug_export', { runIds: [normal[0].runId] }));
    const exportFolder = join(storeDir, 'exports', exportJob.result.artifactId);
    const bundle = JSON.parse(await readFile(join(exportFolder, 'bundle.json'), 'utf8'));
    assert.equal(bundle.includeRaw, false);
    assert.equal(bundle.records.length, 1);
    assert.equal(sdkRequests.length, 0);
    await wait(await accepted('debug_close', { sessionId }));
    const ownedAfterClose = inventory();
    assert.deepEqual(ownedAfterClose, []);
    await call('debug_page', { sessionId }, 'SESSION_NOT_FOUND');
    await client.close();
    client = await connect(['--read-only']);
    assert.equal((await call('debug_capabilities')).readOnly, true);
    const index = JSON.parse((await client.readResource({ uri: 'debug://index' })).contents[0].text);
    assert.ok(index.runs.some(item => item.runId === normal[0].runId));
    await call('debug_export', { runIds: [normal[0].runId] }, 'UNSUPPORTED_CAPABILITY');
    const offline = await call('debug_inspect', { runId: normal[0].runId, refId: normal[0].reportId });
    assert.equal(offline.report.semanticHash, normal[0].report.semanticHash);
    const offlineDiagnosis = await wait(await accepted('debug_diagnose', { runId: normal[0].runId, focus: 'cpu' }));
    assert.ok(offlineDiagnosis.result.reportId);
    const offlineFresh = await call('debug_inspect', { runId: normal[0].runId, refId: offlineDiagnosis.result.reportId });
    assert.equal(offlineFresh.report.runId, normal[0].runId);
    assert.equal((await client.readResource({ uri: 'debug://index' })).contents[0].text, JSON.stringify(index));
    if (!quick) {
      await client.close();
      client = await connect(['--chrome-path', chrome, '--perfetto-path', join(consumer, 'missing trace processor')]);
      const absent = await call('debug_capabilities');
      assert.equal(absent.backends.perfetto.status, 'missing');
      const { result: { sessionId: degradedSession } } = await wait(await accepted('debug_connect', { url }));
      const traces = [];
      for (let iteration = 0; iteration < 3; iteration++) {
        const run = await record(scenario(), undefined, degradedSession);
        const analysis = await diagnose(run.runId);
        assert.equal(run.manifest.status, 'partial');
        assert.equal(analysis.report.status, 'partial');
        assert.ok(analysis.report.coverage.some(item => item.sourceId === 'perfetto' && item.status === 'unavailable'));
        assert.ok(!analysis.report.findings.some(item => item.assessment === 'verified'));
        traces.push({ ...run, ...analysis });
      }
      result.cases.C11 = traces;
      await wait(await accepted('debug_close', { sessionId: degradedSession }));
      assert.deepEqual(inventory(), []);
    }
    assert.deepEqual(clientErrors, []);
    result.packaging = { noSdkRequests: sdkRequests.length, offlineReadOnly: true, sanitizedExport: true, ownedAfterClose };
  }
  await client.close();
  client = undefined;
  result.installedWorkflows = await verifyInstalledWorkflows({ directory: join(consumer, 'Installed Workflow Fixtures'),
    runner: skills.runner, execute: node, cli, connect: store => connect([], store) });
  await writeFile(join(artifacts, `summary${handshakeOnly ? '-handshake' : quick ? '-quick' : ''}.json`), `${JSON.stringify(result, null, 2)}\n`);
  console.log(`PASS installed workflows, npm shim, MCP handshake, tool schemas and ${handshakeOnly ? 'missing Chrome capability' : 'real catalog capture, diagnosis and offline reading'}`);
} finally {
  try { await client?.close(); }
  finally {
    await site?.close();
    const target = await realpath(consumer);
    if (dirname(target) === temp && basename(target).startsWith('agentic-mcp-consumer-')) {
      await rm(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }
}
