import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

const root = resolve(import.meta.dirname, '..', '..');
const [chromePath, output = 'artifacts/C36', mode = 'scoped-approval'] = process.argv.slice(2);
assert(chromePath && ['scoped-approval', 'metadata-probe'].includes(mode),
  'Usage: node research/C36/run.mjs <trusted-local-chrome> [private-output-root] [scoped-approval|metadata-probe]');
const outputRoot = resolve(output);
await mkdir(outputRoot, { recursive: true });
const folder = await mkdtemp(join(outputRoot, 'run-'));
const resultPath = join(folder, 'result.json');
const report = { schemaVersion: 1, caseId: 'C36', mode, node: process.version, os: process.platform, arch: process.arch,
  maximumResponseBytes: 0, attempts: [], verdict: 'running' };
const canary = 'private-contents-fixture-instruction';
const fixture = '<!doctype html><title>C36 approved diagnostics</title><p>C36 fixture</p><iframe src="/child"></iframe>' +
  '<script>' +
  'const api=document.modelContext||navigator.modelContext;' +
  'const inputSchema={type:"object",properties:{},additionalProperties:false};' +
  'const text=v=>({content:[{type:"text",text:typeof v==="string"?v:JSON.stringify(v)}]});' +
  'const note=name=>fetch("/invoke?name="+name,{method:"POST"});' +
  'const register=(name,readOnlyHint,debugging,value,options,extra={})=>api.registerTool({name,description:"' + canary + '",inputSchema,' +
  'annotations:{readOnlyHint,debugging,...extra},execute:async()=>{await note(name);return text(value);}},options);' +
  'let control=new AbortController();let last=0;' +
  '(async()=>{' +
  'await register("probe_main",true,false,{counters:{cache_hits:3,ready:true}},{signal:control.signal});' +
  'await register("probe_debug",true,true,{counters:{debug_reads:7}});' +
  'await register("probe_invalid",true,false,"' + canary + '");' +
  'await register("probe_large",true,false,"' + canary + '".repeat(1000));' +
  'await register("probe_mutates",false,false,{counters:{mutations:1}});' +
  'await register("probe_consequential",true,false,{counters:{mutations:1}},undefined,{consequential:true});' +
  'await fetch("/ack?phase=0",{method:"POST"});' +
  'setInterval(async()=>{const phase=await (await fetch("/phase",{cache:"no-store"})).json();if(phase===last)return;last=phase;' +
  'if(phase===1) history.replaceState(null,"","#route-1");' +
  'if(phase===2){control.abort();control=new AbortController();' +
  'await register("probe_main",true,false,{counters:{cache_hits:9,ready:true}},{signal:control.signal});}' +
  'await fetch("/ack?phase="+phase,{method:"POST"});},80);})();</script>';
const child = '<!doctype html><title>C36 child</title><script>' +
  '(document.modelContext||navigator.modelContext).registerTool({name:"probe_child",description:"child fixture",inputSchema:{type:"object",properties:{}},' +
  'annotations:{readOnlyHint:true},execute:async()=>{await fetch("/invoke?name=probe_child",{method:"POST"});return "child";}});</script>';
report.fixtureSha256 = createHash('sha256').update(fixture).update(child).digest('hex');

let phase = 0;
const acknowledgements = new Set();
const invoked = [];
const site = createServer((request, response) => {
  const requestUrl = new URL(request.url, 'http://127.0.0.1');
  const headers = { 'cache-control': 'no-store' };
  switch (requestUrl.pathname) {
    case '/phase': return response.writeHead(200, { ...headers, 'content-type': 'application/json' }).end(JSON.stringify(phase));
    case '/ack':
      acknowledgements.add(Number(requestUrl.searchParams.get('phase')));
      return response.writeHead(204, headers).end();
    case '/invoke':
      invoked.push(requestUrl.searchParams.get('name'));
      return response.writeHead(204, headers).end();
    case '/child': return response.writeHead(200, { ...headers, 'content-type': 'text/html' }).end(child);
    default: return response.writeHead(200, { ...headers, 'content-type': 'text/html' }).end(fixture);
  }
});
const client = new Client({ name: 'c36-scoped-read-proof', version: '1.0.0' });

async function tool(name, args) {
  const result = await client.callTool({ name, arguments: args }, { timeout: 5000 });
  const bytes = Buffer.byteLength(JSON.stringify(result), 'utf8');
  report.maximumResponseBytes = Math.max(report.maximumResponseBytes, bytes);
  assert.ok(bytes <= 32 * 1024);
  assert.ok(!JSON.stringify(result).includes(canary));
  if (result.isError) throw new Error(name + ' ' + result.structuredContent.error.code);
  return result.structuredContent;
}

async function job(toolName, args) {
  const { jobId } = await tool(toolName, args);
  const end = performance.now() + 10_000;
  do {
    const row = await tool('debug_status', { jobId });
    if (row.terminal) return row;
    await delay(50);
  } while (performance.now() < end);
  throw new Error(toolName + ' deadline exceeded');
}

async function latch(value) {
  const end = performance.now() + 2500;
  while (!acknowledgements.has(value) && performance.now() < end) await delay(50);
  assert.ok(acknowledgements.has(value), 'Fixture did not acknowledge phase ' + value);
  await delay(120);
}

let connected;
let sessionId;
try {
  await new Promise((ok, failed) => { site.once('error', failed); site.listen(0, '127.0.0.1', ok); });
  const origin = 'http://127.0.0.1:' + site.address().port;
  const approved = ['probe_main', 'probe_invalid', 'probe_large', 'probe_mutates', 'probe_child']
    .map(name => ['--allow-app-diagnostic', origin + '/#webmcp:' + name]).flat();
  if (mode === 'metadata-probe') approved.push('--allow-app-diagnostic', origin + '/#webmcp:probe_consequential');
  approved.push('--allow-app-diagnostic', origin + '/#third-party:probe_debug');
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [join(root, 'packages/server/dist/cli.mjs'), '--chrome-path', resolve(chromePath), '--offline',
      '--store-dir', join(folder, 'store'), '--experimental-webmcp', ...approved],
    stderr: 'ignore',
  });
  await client.connect(transport, { timeout: 5000 });
  connected = true;
  const connection = await job('debug_connect', { url: origin, revision: 'c36-owned-fixture' });
  assert.equal(connection.state, 'succeeded');
  sessionId = connection.result.sessionId;
  await latch(0);

  async function app(operation, toolRef) {
    const row = await job('debug_app', { operation, sessionId, toolRef });
    report.attempts.push({ operation, state: row.state, errorCode: row.error?.code ?? null, result: row.result?.application });
    return row;
  }

  const initial = (await app('list')).result.application;
  assert.deepEqual(initial.tools.map(item => item.name).sort(), ['probe_debug', 'probe_invalid', 'probe_large', 'probe_main']);
  assert.equal(initial.categories.webmcp.status, 'available');
  assert.equal(initial.categories['third-party'].status, 'available');
  assert.equal(initial.categories['third-party-event'].status, 'unavailable');
  const initialMain = initial.tools.find(item => item.name === 'probe_main');
  const ordinary = await app('read', initialMain.id);
  assert.deepEqual(ordinary.result.application.counters, { cache_hits: 3, ready: true });
  const debug = await app('read', initial.tools.find(item => item.name === 'probe_debug').id);
  assert.deepEqual(debug.result.application.counters, { debug_reads: 7 });
  const invalid = await app('read', initial.tools.find(item => item.name === 'probe_invalid').id);
  assert.equal(invalid.error.code, 'UNSUPPORTED_CAPABILITY');
  const excessive = await app('read', initial.tools.find(item => item.name === 'probe_large').id);
  assert.equal(excessive.error.code, 'LIMIT_EXCEEDED');

  phase = 1;
  await latch(1);
  const oldRoute = await app('read', initialMain.id);
  assert.equal(oldRoute.error.code, 'STALE_PAGE');
  const routed = (await app('list')).result.application.tools.find(item => item.name === 'probe_main');
  assert.equal(routed.scope.documentId, initialMain.scope.documentId);
  assert.notEqual(routed.scope.navigationEpoch, initialMain.scope.navigationEpoch);

  phase = 2;
  await latch(2);
  const oldRegistration = await app('read', routed.id);
  assert.equal(oldRegistration.error.code, 'STALE_PAGE');
  const discovered = (await app('list')).result.application.tools.find(item => item.name === 'probe_main');
  assert.equal(discovered.scope.documentId, routed.scope.documentId);
  assert.equal(discovered.scope.navigationEpoch, routed.scope.navigationEpoch);
  assert.notEqual(discovered.discoveryGeneration, routed.discoveryGeneration);
  assert.notEqual(discovered.id, routed.id);
  const replacement = await app('read', discovered.id);
  assert.deepEqual(replacement.result.application.counters, { cache_hits: 9, ready: true });
  assert.deepEqual(invoked.sort(), ['probe_debug', 'probe_invalid', 'probe_large', 'probe_main', 'probe_main']);
  report.verdict = 'passed';
} catch (error) {
  report.verdict = 'failed';
  report.failure = error.message;
  process.exitCode = 1;
} finally {
  try {
    if (sessionId) report.cleanup = (await job('debug_close', { sessionId })).state;
  } finally {
    if (connected) await client.close();
    if (site.listening) await new Promise(done => site.close(done));
    report.independentInvocationCounts = Object.fromEntries([...new Set(invoked)].map(name => [name, invoked.filter(item => item === name).length]));
    await writeFile(resultPath, JSON.stringify(report, null, 2) + '\n');
    console.log(JSON.stringify({ verdict: report.verdict, result: resultPath, failure: report.failure }));
  }
}
