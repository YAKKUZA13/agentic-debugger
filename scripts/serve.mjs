import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const example = join(root, 'examples', 'catalog');
const items = [
  ['F-104', 'Corner bracket', 48], ['F-122', 'Cable saddle', 120], ['F-216', 'Spring washer', 280],
  ['F-238', 'Angle bracket', 36], ['F-303', 'Nylon spacer', 64], ['F-405', 'Pan-head screw', 156],
  ['F-428', 'Steel hinge', 24], ['F-502', 'Blind rivet', 192],
].map(([code, name, stock]) => ({ code, name, stock }));
const pages = {
  '/': ['index.html', 'text/html'], '/catalog.mjs': ['catalog.mjs', 'text/javascript'], '/styles.css': ['styles.css', 'text/css'],
};
const sdkFiles = new Set(['index.js', 'core.js', 'browser.js', 'webmcp.js']);

export async function serveDemo({ sdk = join(root, 'dist'), port = 0, slowDelayMs = 360, onSdkRequest, getBuildId } = {}) {
  let slowDelay;
  function setSlowDelay(milliseconds) {
    if (!Number.isInteger(milliseconds) || milliseconds < 0 || milliseconds > 3000) throw new RangeError('slowDelayMs must be between 0 and 3000');
    slowDelay = milliseconds;
  }
  setSlowDelay(slowDelayMs);
  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url, 'http://127.0.0.1');
      const buildId = getBuildId?.();
      if (buildId) response.setHeader('X-Agentic-Build-Id', buildId);
      if (request.method === 'POST' && url.pathname === '/api/privacy') {
        request.resume();
        response.writeHead(204).end();
        return;
      }
      if (request.method !== 'GET') { response.writeHead(405, { Allow: 'GET' }).end(); return; }
      if (url.pathname === '/api/items') {
        if (url.searchParams.get('slow') === 'true') await delay(slowDelay);
        if (url.searchParams.get('error') === 'true') {
          response.writeHead(500, { 'content-type': 'application/json' }).end('{"error":"fixture"}');
          return;
        }
        const search = (url.searchParams.get('q') ?? '').trim().toLowerCase();
        const matches = items.filter(item => `${item.code} ${item.name}`.toLowerCase().includes(search));
        response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(matches));
        return;
      }
      const sdkFile = url.pathname.startsWith('/sdk/') ? url.pathname.slice(5) : '';
      const asset = pages[url.pathname];
      if (asset) {
        const [file, type] = asset;
        const source = await readFile(join(example, file));
        response.writeHead(200, { 'content-type': `${type}; charset=utf-8` }).end(source);
      } else if (sdkFiles.has(sdkFile)) {
        onSdkRequest?.(sdkFile);
        const source = await readFile(join(sdk, sdkFile));
        response.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' }).end(source);
      } else response.writeHead(404).end();
    } catch (error) {
      console.error(error.message);
      if (!response.headersSent) response.writeHead(500);
      response.end();
    }
  });
  await new Promise((ready, fail) => {
    server.once('error', fail);
    server.listen(port, '127.0.0.1', ready);
  });
  return { origin: `http://127.0.0.1:${server.address().port}`, setSlowDelay,
    close: () => new Promise(resolve => server.close(resolve)) };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const site = await serveDemo({ port: Number(process.env.DEBUGGER_DEMO_PORT ?? 4173) });
  console.log(`Catalog with diagnostics: ${site.origin}/?debug=1`);
}
