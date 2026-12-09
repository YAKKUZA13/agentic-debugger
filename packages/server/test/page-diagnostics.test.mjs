import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { browserBinaryPaths } from '../src/browser.mjs';
import { createDocumentTracker } from '../src/documents.mjs';
import { capturePageImage, domSnapshot, pageCapabilities, pageLimits, pageResultSchema, savePageImage, upstreamPageId } from '../src/page-diagnostics.mjs';

const origin = 'http://127.0.0.1:4173';
const privateValue = 'fixture-private-value-481';
const cli = fileURLToPath(new URL('../dist/cli.mjs', import.meta.url));

async function temporary(t) {
  const root = await mkdtemp(join(tmpdir(), 'debug-page-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function startClient(args) {
  const client = new Client({ name: 'local-page-fixture', version: '1.0.0' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [cli, '--offline', ...args] }));
  return client;
}

test('page association uses the pinned structured shape and refuses ambiguous or untyped replies', () => {
  const page = { id: 1, url: 'about:blank', title: '', selected: true };
  const content = [{ type: 'text', text: '## Pages\n1: about:blank [selected]' }];
  assert.equal(upstreamPageId({ content, structuredContent: { pages: [page] } }, page.url), 1);
  for (const result of [{ content }, { structuredContent: { pages: [page, page] } },
    { structuredContent: { pages: [{ ...page, id: '1' }] } }, { structuredContent: { pages: [{ ...page, url: origin }] } }]) {
    assert.throws(() => upstreamPageId(result, page.url), { code: 'INCOMPATIBLE_BACKEND' });
  }
});

test('same-document navigation during a CDP read invalidates its reply', async () => {
  class PageCdp extends EventEmitter {
    async send(method, args) {
      switch (method) {
        case 'Runtime.addBinding': this.world = args.executionContextName; return {};
        case 'Page.getFrameTree': return { frameTree: { frame: { id: 'main' } } };
        case 'Page.createIsolatedWorld':
          this.emit('Runtime.executionContextCreated', { context: { name: this.world, id: 1, uniqueId: 'private', auxData: { frameId: 'main' } } });
          return { executionContextId: 1 };
        case 'Runtime.evaluate':
          assert.equal(args.uniqueContextId, 'private');
          this.emit('Page.navigatedWithinDocument', { frameId: 'main' });
          return { result: { value: 42 } };
        default: return {};
      }
    }
  }
  const tracker = await createDocumentTracker(new PageCdp());
  await assert.rejects(tracker.read(() => 42), { code: 'STALE_PAGE' });
  assert.equal(tracker.epoch(), 1);
});

test('fixed DOM reader caps rows and scans, and never reads fixture content fields', async () => {
  const protectedElement = (localName, matches) => ({
    localName, type: 'search', matches: () => matches,
    get value() { assert.fail('Read form value'); },
    get innerText() { assert.fail('Read text'); },
    getAttribute() { assert.fail('Read attribute'); },
  });
  const body = {};
  const elements = Array.from({ length: 101 }, (_, index) => {
    const element = protectedElement(index ? privateValue : 'input', true);
    element.parentElement = body;
    return element;
  });
  const evaluate = (nodes, fn, args) => {
    let index = 0;
    const fixture = {
      body, createTreeWalker: () => ({ nextNode: () => nodes[index++] }),
      get cookie() { assert.fail('Read cookie'); },
    };
    return Function('document', 'NodeFilter', 'args', `return (${fn})(args)`)(fixture, { SHOW_ELEMENT: 1 }, args);
  };
  const snapshot = await domSnapshot((fn, args) => evaluate(elements, fn, args));
  assert.equal(snapshot.rows.length, pageLimits.domRows);
  assert.equal(snapshot.truncated, true);
  assert.deepEqual(snapshot.rows[0], { tag: 'input', type: 'search', css: 'body > :nth-child(1)' });
  assert.equal(snapshot.rows[1].tag, 'other');
  const serialized = pageResultSchema.parse({ documentId: 'document-' + 'a'.repeat(32), navigationEpoch: 0, ...snapshot });
  assert(!JSON.stringify(serialized).includes(privateValue));
  assert(Buffer.byteLength(JSON.stringify(serialized)) < 32 * 1024);
  const noncandidate = protectedElement('div', false);
  const capped = await domSnapshot((fn, args) => evaluate(Array(pageLimits.domNodes + 1).fill(noncandidate), fn, args));
  assert.deepEqual(capped.rows, []);
  assert.equal(capped.reason, 'DOM scan limit reached.');
  await assert.rejects(domSnapshot(async () => ({ rows: [{ tag: 'input', value: privateValue }], capped: null })),
    { code: 'INCOMPATIBLE_BACKEND' });
});

test('screenshot enforces clipping, typed bounds and private local staging cleanup', async t => {
  const profile = await temporary(t);
  const bytes = Buffer.from('ffd8ffd9', 'hex'); // Marker-only input for the adapter fixture.
  const send = async (name, args, data = bytes.toString('base64')) => {
    if (name === 'Page.getLayoutMetrics') return { cssVisualViewport: { pageX: 8, pageY: 16, clientWidth: 1400, clientHeight: 900 } };
    assert.equal(name, 'Page.captureScreenshot');
    assert.deepEqual(args.clip, { x: 8, y: 16, width: 800, height: 600, scale: 1 });
    assert.equal(args.captureBeyondViewport, false);
    return { data };
  };
  const image = await capturePageImage(send);
  await assert.rejects(capturePageImage((name, args) => send(name, args, 'a'.repeat(pageLimits.imageBytes * 2))), { code: 'LIMIT_EXCEEDED' });
  await assert.rejects(capturePageImage((name, args) => send(name, args, 'bad')), { code: 'INCOMPATIBLE_BACKEND' });
  await assert.rejects(savePageImage(profile, image, () => { throw Object.assign(new Error(), { code: 'STALE_PAGE' }); }), { code: 'STALE_PAGE' });
  assert.deepEqual(await readdir(profile), []);
  const metadata = await savePageImage(profile, image, () => {});
  assert.deepEqual(metadata, { mimeType: 'image/jpeg', bytes: bytes.length, width: 800, height: 600 });
  const file = join(profile, 'page-screenshot.jpg');
  assert.deepEqual(await readFile(file), bytes);
  if (process.platform !== 'win32') assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.deepEqual(await readdir(profile), ['page-screenshot.jpg']);
});

test('capabilities distinguish policy, missing dependency and owned-session states', () => {
  const available = { chrome: { status: 'available' }, devtools: { status: 'available' } };
  const config = { screenshotOrigins: [origin] };
  assert.equal(pageCapabilities(config, available).screenshot.status, 'requires-session');
  assert.equal(pageCapabilities(config, available, { origin }).screenshot.status, 'available');
  assert.equal(pageCapabilities(config, available, { origin: 'http://localhost:4173' }).screenshot.status, 'disabled');
  assert.equal(pageCapabilities(config, { ...available, chrome: { status: 'missing' } }).dom.code, 'DEPENDENCY_MISSING');
  assert.equal(pageCapabilities({ ...config, readOnly: true }, available).dom.code, 'UNSUPPORTED_CAPABILITY');
});

test('public stdio discovery and denial keep read-only, missing session and screenshot policy distinct', async t => {
  const store = await temporary(t);
  const invoke = (client, name, args = {}) => client.callTool({ name, arguments: args });
  const sessionId = 'session-fixture';
  const client = await startClient(['--store-dir', store]);
  try {
    assert((await client.listTools()).tools.some(tool => tool.name === 'debug_page' && !tool.annotations.destructiveHint));
    for (const [args, code] of [
      [{ url: 'https://outside-policy.invalid/' }, 'TARGET_NOT_ALLOWED'],
      [{ url: origin, unexpected: true }, 'INVALID_ARGUMENT'],
      [{ url: origin, revision: 'x'.repeat(256 * 1024) }, 'LIMIT_EXCEEDED'],
    ]) {
      const denied = await invoke(client, 'debug_connect', args);
      assert.equal(denied.isError, true);
      assert.equal(denied.structuredContent.error.code, code);
    }
    const result = await invoke(client, 'debug_capabilities');
    assert.equal(result.structuredContent.page.screenshot.status, 'disabled');
    assert.equal(result.structuredContent.backends.workerMessages.status, 'unavailable');
    assert.equal(result.structuredContent.backends.gpuTimers.status, 'unavailable');
    assert.match(result.structuredContent.backends.workerInventory.provenance, /view=workers/);
    assert.match(result.structuredContent.backends.graphicsInventory.provenance, /view=graphics/);
    assert(Buffer.byteLength(JSON.stringify(result)) <= 32 * 1024);
    for (const [view, code] of [['dom', 'SESSION_NOT_FOUND'], ['workers', 'SESSION_NOT_FOUND'], ['graphics', 'SESSION_NOT_FOUND'], ['screenshot', 'UNSUPPORTED_CAPABILITY']]) {
      const denied = await invoke(client, 'debug_page', { sessionId, view });
      assert.equal(denied.isError, true);
      assert.equal(denied.structuredContent.error.code, code);
    }
    const capabilityResource = await client.readResource({ uri: 'debug://capabilities' });
    assert.deepEqual(JSON.parse(capabilityResource.contents[0].text).page, result.structuredContent.page);
  } finally { await client.close(); }
  const reader = await startClient(['--store-dir', store, '--read-only', '--allow-page-screenshot', origin]);
  try {
    const capabilities = await invoke(reader, 'debug_capabilities');
    assert.equal(capabilities.structuredContent.page.screenshot.status, 'unavailable');
    for (const view of ['workers', 'graphics']) {
      const denied = await invoke(reader, 'debug_page', { sessionId, view });
      assert.equal(denied.structuredContent.error.code, 'UNSUPPORTED_CAPABILITY');
    }
    const denied = await invoke(reader, 'debug_page', { sessionId, view: 'dom' });
    assert.equal(denied.structuredContent.error.code, 'UNSUPPORTED_CAPABILITY');
    for (const [tool, args] of [
      ['debug_connect', { url: origin }],
      ['debug_app', { operation: 'list', sessionId: 'session-01234567-0123-4123-a123-0123456789ab' }],
      ['debug_export', { runIds: ['run-01234567-0123-4123-a123-0123456789ab'], includeRaw: true }],
    ]) {
      const result = await invoke(reader, tool, args);
      assert.equal(result.isError, true);
      assert.equal(result.structuredContent.error.code, 'UNSUPPORTED_CAPABILITY');
    }
  } finally { await reader.close(); }
});

const chrome = browserBinaryPaths({ chromePath: process.env.AGENTIC_DEBUGGER_PAGE_TEST_CHROME }).chrome;
test('live owned titleless fixture survives same-document routes and cleans up private screenshots', { skip: !chrome, timeout: 45000 }, async t => {
  const store = await temporary(t);
  const site = createServer((request, response) => {
    if (request.url === '/worker.js') {
      response.writeHead(200, { 'Content-Type': 'text/javascript' });
      response.end('onmessage = () => {};');
      return;
    }
    response.writeHead(200, { 'Content-Type': 'text/html', 'Set-Cookie': 'fixture=' + privateValue });
    response.end(`<!doctype html><script>window.fixtureWorkers = [new Worker('/worker.js'), new Worker('/worker.js')];</script><main><input value="${privateValue}" data-testid="${privateValue}"><button onclick="location.hash='next'">Next</button>${'<button>Item</button>'.repeat(101)}</main>`);
  });
  site.listen(0, '127.0.0.1');
  await once(site, 'listening');
  t.after(() => { site.closeAllConnections(); site.close(); });
  const url = `http://127.0.0.1:${site.address().port}`;
  const client = await startClient(['--store-dir', store, '--chrome-path', chrome, '--allow-page-screenshot', url]);
  const call = (name, args) => client.callTool({ name, arguments: args });
  async function success(name, args) {
    const value = await call(name, args);
    assert(!value.isError, JSON.stringify(value.structuredContent));
    return value.structuredContent;
  }
  async function job(name, args) {
    const { jobId } = await success(name, args);
    const deadline = AbortSignal.timeout(20000);
    while (true) {
      const result = await success('debug_status', { jobId });
      if (result.terminal) {
        assert.equal(result.state, 'succeeded', JSON.stringify(result));
        return result.result;
      }
      await delay(25, undefined, { signal: deadline });
    }
  }
  try {
    const { sessionId } = await job('debug_connect', { url: `${url}/?private=${privateValue}` });
    const first = await success('debug_page', { sessionId, view: 'dom' });
    assert.equal(first.rows.length, 100);
    assert.equal(first.truncated, true);
    assert(!JSON.stringify(first).includes(privateValue));
    const deadline = AbortSignal.timeout(5000);
    let workerView;
    do {
      workerView = await success('debug_page', { sessionId, view: 'workers' });
      if (workerView.workers.targets.length === 2) break;
      await delay(50, undefined, { signal: deadline });
    } while (true);
    assert.equal(workerView.workers.status, 'snapshot');
    assert.equal(workerView.documentId, first.documentId);
    const graphics = await success('debug_page', { sessionId, view: 'graphics' });
    assert.equal(graphics.graphics.scope, 'owned-browser');
    assert(['software-reported', 'unverified'].includes(graphics.graphics.acceleration));
    const picture = await success('debug_page', { sessionId, view: 'screenshot' });
    const path = join(store, picture.screenshot.path);
    assert.equal((await stat(path)).size, picture.screenshot.bytes);
    const scenario = { schemaVersion: 1, name: 'page-route', startUrl: `${url}/?private=${privateValue}`,
      steps: [{ id: 'route', action: 'click', locator: { css: 'button:first-of-type' } }],
      assertions: [{ id: 'errors', kind: 'noPageErrors' }] };
    await job('debug_record', { sessionId, scenario, capture: 'baseline' });
    const next = await success('debug_page', { sessionId, view: 'dom' });
    assert(next.navigationEpoch > first.navigationEpoch);
    assert(!JSON.stringify(next).includes(privateValue));
    await job('debug_close', { sessionId });
    assert.equal((await call('debug_page', { sessionId })).structuredContent.error.code, 'SESSION_NOT_FOUND');
    await assert.rejects(stat(path), { code: 'ENOENT' });
  } finally { await client.close(); }
});
