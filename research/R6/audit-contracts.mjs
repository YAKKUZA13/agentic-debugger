import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, mkdir, mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import puppeteer from 'puppeteer-core';
import { ownedEnvironment } from '../../packages/server/src/browser.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));
const cli = join(root, 'packages/server/dist/cli.mjs');
const upstreamRoot = join(root, 'node_modules/chrome-devtools-mcp');
const policy = ['--pageIdRouting', '--no-performanceCrux', '--no-usageStatistics',
  '--no-javascriptEvaluation', '--no-fileNavigations', '--no-sourceMaps'];
const optional = ['--memoryDebugging', '--categoryExperimentalThirdParty', '--categoryExperimentalWebmcp'];
const childEnv = ownedEnvironment({
  CHROME_DEVTOOLS_MCP_NO_USAGE_STATISTICS: '1',
  CHROME_DEVTOOLS_MCP_NO_UPDATE_CHECKS: '1',
});
const config = parseArgs({ options: {
  output: { type: 'string', default: 'artifacts/upstream-runtime.json' },
  chrome: { type: 'string', default: process.env.AGENTIC_DEBUGGER_CHROME ??
    (process.platform === 'win32' ? 'C:/Program Files/Google/Chrome/Application/chrome.exe' : '/usr/bin/google-chrome') },
  'discovery-only': { type: 'boolean' },
} }).values;

const load = async path => JSON.parse(await readFile(path, 'utf8'));
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
  }
  return value;
}
const hash = value => createHash('sha256').update(value).digest('hex');
const objectHash = value => hash(JSON.stringify(canonical(value)));
const workspace = await mkdtemp(join(tmpdir(), 'ad15-contracts-'));
const packageData = await load(join(upstreamRoot, 'package.json'));
const lock = await load(join(root, 'package-lock.json'));
const devtools = join(upstreamRoot, packageData.bin['chrome-devtools-mcp']);
const upstreamSource = dirname(dirname(devtools));
const { ToolCategory } = await import(pathToFileURL(join(upstreamSource, 'tools/categories.js')));
const entries = {};
const result = {
  schemaVersion: 1,
  revision: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim(),
  environment: { node: process.version, os: process.platform, arch: process.arch },
  dependencies: Object.fromEntries(Object.entries((await load(join(root, 'packages/server/package.json'))).dependencies)
    .map(([name, version]) => [name, { version, integrity: lock.packages[`node_modules/${name}`]?.integrity }])),
  categories: {}, catalogs: {}, definitionsBySha256: entries, calls: {},
};

async function usingMcp(bin, args, handler) {
  const client = new Client({ name: 'agentic-debugger-contract-audit', version: '1.0.0' });
  const transport = new StdioClientTransport({ command: process.execPath, args: [bin, ...args],
    cwd: workspace, stderr: 'ignore', env: childEnv, maxBufferSize: 2 * 1024 * 1024 });
  try {
    await client.connect(transport, { timeout: 8000 });
    return await handler(client);
  } finally { await client.close(); }
}

async function catalog(client, name, flags) {
  const tools = {};
  let cursor;
  let pages = 0;
  do {
    if (++pages > 10) throw new Error('tools/list exceeded its audit page budget');
    const listing = await client.listTools(cursor ? { cursor } : undefined, { timeout: 8000 });
    for (const tool of listing.tools) {
      const digest = objectHash(tool);
      entries[digest] = tool;
      tools[tool.name] = digest;
    }
    cursor = listing.nextCursor;
  } while (cursor);
  result.catalogs[name] = { flags, server: client.getServerVersion(), capabilities: client.getServerCapabilities(),
    tools: Object.fromEntries(Object.keys(tools).sort().map(tool => [tool, tools[tool]])) };
  return result.catalogs[name];
}

function summarizeCall(reply) {
  return {
    replyType: 'tool-result', fields: Object.keys(reply).sort(),
    resultBytes: Buffer.byteLength(JSON.stringify(reply)),
    contentTypes: reply.content?.map(item => item.type) ?? [],
    isError: reply.isError ?? null,
    textSignals: (reply.content ?? []).filter(item => item.type === 'text').flatMap(item => [
      [/already running/i, 'TRACE_ALREADY_RUNNING'], [/no (?:active )?performance trace/i, 'NO_ACTIVE_TRACE'],
      [/performance trace (?:was |is |has been )?(?:stopped|recorded|being recorded)/i, 'TRACE_RECOGNIZED'],
      [/invalid|expected/i, 'VALIDATION_TEXT'], [/not found|does not exist/i, 'NOT_FOUND'],
      [/^Error:/i, 'ERROR_PREFIX'], [/^## Pages/m, 'PAGES'], [/contract-audit-fixture/, 'LOCAL_FIXTURE_MARKER'],
    ].filter(([pattern]) => pattern.test(item.text)).map(([, signal]) => signal)),
    structuredFields: reply.structuredContent ? Object.keys(reply.structuredContent).sort() : [],
    code: reply.structuredContent?.error?.code ?? null,
  };
}

async function call(client, label, name, args) {
  const start = performance.now();
  try {
    const reply = await client.callTool({ name, arguments: args }, { timeout: 12000 });
    result.calls[label] = { tool: name, elapsedMs: Math.round(performance.now() - start), ...summarizeCall(reply) };
    return reply;
  } catch (error) {
    result.calls[label] = { tool: name, elapsedMs: Math.round(performance.now() - start),
      replyType: Number.isInteger(error.code) ? 'rpc-error' : 'client-error', code: error.code ?? null, name: error.name };
    return undefined;
  }
}

const liveDomains = {
  Browser: ['getVersion'], SystemInfo: ['getInfo', 'getProcessInfo'],
  Target: ['getTargetInfo', 'getTargets', 'attachToTarget', 'detachFromTarget'],
  Page: ['enable', 'addScriptToEvaluateOnNewDocument', 'getFrameTree'],
  Runtime: ['enable', 'getIsolateId', 'getHeapUsage'],
  Tracing: ['getCategories', 'start', 'end', 'requestMemoryDump', 'recordClockSyncMarker'],
  IO: ['read', 'close'], Profiler: ['setSamplingInterval', 'start', 'stop', 'startPreciseCoverage'],
  HeapProfiler: ['startSampling', 'getSamplingProfile', 'stopSampling', 'startTrackingHeapObjects',
    'stopTrackingHeapObjects', 'takeHeapSnapshot', 'collectGarbage'],
  Memory: ['getDOMCounters', 'startSampling', 'getSamplingProfile', 'getAllTimeSamplingProfile', 'stopSampling'],
  Performance: ['enable', 'getMetrics'], Network: ['enable'], ServiceWorker: ['enable'],
  CacheStorage: ['requestCacheNames'], Storage: ['getUsageAndQuota'], DOM: ['getDocument'],
  DOMSnapshot: ['captureSnapshot'], CSS: ['getMatchedStylesForNode', 'startRuleUsageTracking'],
  Accessibility: ['getFullAXTree'], Overlay: ['enable'], Debugger: ['enable'],
};

function fixture(request, reply) {
  if (request.url === '/fixture.json') {
    reply.writeHead(200, { 'content-type': 'application/json' }).end('{"fixture":true}');
    return;
  }
  reply.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(`<!doctype html>
<title>contract-audit-fixture</title><p>contract-audit-fixture</p>
<script>
  console.info('contract-audit-fixture');
  fetch('/fixture.json');
  const api = navigator.modelContext ?? document.modelContext;
  if (api?.registerTool) {
    for (const [name, debugging] of [['audit_read', false], ['audit_debug', true]]) {
      Promise.resolve().then(() => api.registerTool({ name, description: 'Read synthetic audit fixture',
        inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true, debugging },
        execute: () => ({ content: [{ type: 'text', text: 'contract-audit-fixture' }] }) })).catch(() => {});
    }
  }
</script>`);
}

async function runLive() {
  const web = createServer(fixture);
  await new Promise((resolveListen, reject) => {
    web.once('error', reject);
    web.listen(0, '127.0.0.1', resolveListen);
  });
  let browser;
  try {
    browser = await puppeteer.launch({ executablePath: config.chrome, headless: true,
      env: childEnv,
      userDataDir: join(workspace, 'chrome-profile'), timeout: 12000, protocolTimeout: 12000,
      args: ['--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0',
        '--enable-blink-features=WebMCP,WebMCPTesting', '--enable-features=WebMCP'] });
    const endpoint = new URL(browser.wsEndpoint());
    if (endpoint.hostname !== '127.0.0.1') throw new Error('Expected an owned loopback CDP endpoint');
    const protocol = await (await fetch(`http://${endpoint.host}/json/protocol`, { signal: AbortSignal.timeout(6000) })).json();
    result.cdp = { browser: await browser.version(), protocolVersion: protocol.version, protocolSha256: objectHash(protocol),
      commands: {}, events: {}, calls: {} };
    for (const domain of protocol.domains.filter(item => Object.hasOwn(liveDomains, item.domain))) {
      for (const method of domain.commands?.filter(item => liveDomains[domain.domain].includes(item.name)) ?? []) {
        result.cdp.commands[`${domain.domain}.${method.name}`] = { hash: objectHash(method),
          experimental: Boolean(method.experimental || domain.experimental), parameters: method.parameters ?? [],
          returns: method.returns ?? [] };
      }
      for (const event of domain.events ?? []) {
        result.cdp.events[`${domain.domain}.${event.name}`] = objectHash(event);
      }
    }
    const [page] = await browser.pages();
    const scope = await page.createCDPSession();
    const browserScope = await browser.target().createCDPSession();
    try {
      const cdpCalls = [
        [browserScope, 'Browser.getVersion'], [browserScope, 'SystemInfo.getInfo'], [browserScope, 'SystemInfo.getProcessInfo'],
        [scope, 'SystemInfo.getInfo', 'page-negative'], [scope, 'Page.getFrameTree'], [scope, 'Target.getTargetInfo'],
        [scope, 'Runtime.getIsolateId'], [scope, 'Runtime.getHeapUsage'], [scope, 'Memory.getDOMCounters'],
        [browserScope, 'Tracing.getCategories'], [scope, 'Tracing.getCategories', 'page-control'],
        [scope, 'Runtime.getHeapUsage', 'wrong-params', { badArgument: true }],
      ];
      for (const [client, method, label = 'positive', parameters] of cdpCalls) {
        try {
          const value = await client.send(method, parameters);
          result.cdp.calls[`${method}.${label}`] = { status: 'ok', fields: Object.keys(value).sort(),
            ...(method === 'Tracing.getCategories' ? { categoryCount: value.categories.length } : {}) };
        } catch (error) { result.cdp.calls[`${method}.${label}`] = { status: 'error', name: error.name }; }
      }
      const flags = [...policy, ...optional, `--wsEndpoint=${endpoint.href}`, `--filesystemRoot=${workspace}`];
      await usingMcp(devtools, flags, async client => {
        await catalog(client, 'live', [...policy, ...optional, '--wsEndpoint=<owned-loopback>', '--filesystemRoot=<owned-temp>']);
        const pageUrl = `http://127.0.0.1:${web.address().port}/`;
        await page.goto(pageUrl, { timeout: 8000 });
        const pages = await call(client, 'pages.valid', 'list_pages', {});
        const line = pages?.content?.find(item => item.type === 'text')?.text.split('\n').find(row => row.includes(pageUrl));
        const pageId = Number(line?.match(/^([0-9]+): /)?.[1]);
        if (!Number.isSafeInteger(pageId)) throw new Error('Could not resolve the owned page through list_pages');
        await call(client, 'snapshot.valid', 'take_snapshot', { pageId });
        await call(client, 'snapshot.invalid-page', 'take_snapshot', { pageId: 2147483647 });
        await call(client, 'network.valid', 'list_network_requests', { pageId, pageSize: 3 });
        await call(client, 'network.invalid-type', 'list_network_requests', { pageId: 'invalid' });
        await call(client, 'console.valid', 'list_console_messages', { pageId, pageSize: 3 });
        await call(client, 'console.invalid-page', 'list_console_messages', { pageId: 2147483647 });
        const trace = join(workspace, 'fixture-trace.json.gz');
        const traceArgs = { pageId, reload: false, autoStop: false };
        await call(client, 'trace.stop.no-active', 'performance_stop_trace', { pageId });
        await call(client, 'trace.start', 'performance_start_trace', traceArgs);
        await call(client, 'trace.start.competing', 'performance_start_trace', traceArgs);
        await page.evaluate(() => performance.mark('contract-audit-fixture'));
        await call(client, 'trace.stop', 'performance_stop_trace', { pageId, filePath: trace });
        const heap = join(workspace, 'fixture.heapsnapshot');
        await call(client, 'heap.take', 'take_heapsnapshot', { pageId, filePath: heap });
        await call(client, 'heap.take.invalid-page', 'take_heapsnapshot', { pageId: 2147483647, filePath: heap });
        await call(client, 'heap.summary', 'get_heapsnapshot_summary', { filePath: heap, maxNameLength: 32 });
        await call(client, 'heap.summary.missing', 'get_heapsnapshot_summary', { filePath: join(workspace, 'missing.heapsnapshot') });
        await call(client, 'heap.close', 'close_heapsnapshot', { filePath: heap });
        for (const [backend, list, execute, name, inputKey] of [
          ['webmcp', 'list_webmcp_tools', 'execute_webmcp_tool', 'audit_read', 'input'],
          ['third-party', 'list_3p_developer_tools', 'execute_3p_developer_tool', 'audit_debug', 'params'],
        ]) {
          const listing = await call(client, `${backend}.list`, list, { pageId });
          const discovered = JSON.stringify(listing?.content ?? []).includes(name);
          result.calls[`${backend}.list`].fixtureToolDiscovered = discovered;
          if (discovered) await call(client, `${backend}.execute`, execute, { pageId, toolName: name, [inputKey]: '{}' });
          await call(client, `${backend}.execute.missing`, execute, { pageId, toolName: 'missing_fixture_tool', [inputKey]: '{}' });
        }
        result.artifacts = {};
        for (const [name, path] of [['trace', trace], ['heap', heap]]) {
          const file = await stat(path).catch(() => undefined);
          if (!file) result.artifacts[name] = { status: 'missing' };
          else if (file.size > 16 * 1024 * 1024) result.artifacts[name] = { status: 'over-audit-budget', bytes: file.size };
          else result.artifacts[name] = { bytes: file.size, sha256: hash(await readFile(path)) };
        }
      });
    } finally { await Promise.allSettled([scope.detach(), browserScope.detach()]); }
  } finally {
    await browser?.close();
    await new Promise(resolveClose => web.close(resolveClose));
  }
}

try {
  const storage = join(workspace, 'store');
  await usingMcp(cli, ['--offline', `--store-dir=${storage}`], async client => {
    await catalog(client, 'agentic-debugger', ['--offline', '--store-dir=<owned-temp>']);
    const good = await call(client, 'agentic.capabilities', 'debug_capabilities', {});
    result.agenticCapabilities = good?.structuredContent;
    await call(client, 'agentic.capabilities.invalid', 'debug_capabilities', { unexpected: true });
  });
  result.storeDirectories = (await readdir(storage, { withFileTypes: true })).filter(item => item.isDirectory()).map(item => item.name).sort();
  const base = await usingMcp(devtools, policy, client => catalog(client, 'base', policy));
  for (let mask = 1; mask < 2 ** optional.length; mask++) {
    const flags = [...policy, ...optional.filter((_, index) => mask & (1 << index))];
    await usingMcp(devtools, flags, client => catalog(client, `opt-in-${mask}`, flags));
  }
  const combined = result.catalogs['opt-in-7'];
  for (const category of Object.values(ToolCategory)) {
    const flag = `category${category.charAt(0).toUpperCase()}${category.slice(1)}`;
    const disable = ['input', 'navigation', 'emulation', 'performance', 'network', 'debugging', 'memory',
      'experimentalThirdParty', 'experimentalWebmcp'].includes(category);
    const flags = [...policy, ...optional.filter(arg => arg !== `--${flag}`), `--${disable ? 'no-' : ''}${flag}`];
    const tested = await usingMcp(devtools, flags, client => catalog(client, `category-${category}`, flags));
    const reference = disable ? combined : tested;
    const comparison = disable ? tested : combined;
    const tools = Object.keys(reference.tools).filter(key => !comparison.tools[key]);
    result.categories[category] = { enabledByDefault: tools.some(name => Object.hasOwn(base.tools, name)), tools };
  }
  if (!config['discovery-only']) await runLive();
} catch (error) {
  result.auditError = { name: error.name, code: error.code ?? null };
  throw error;
} finally {
  const destination = resolve(config.output);
  await mkdir(dirname(destination), { recursive: true });
  await writeFile(destination, `${JSON.stringify(result, null, 2)}\n`);
  await rm(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
