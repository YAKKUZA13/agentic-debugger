import { createServer } from 'node:http';
import { mkdir, writeFile } from 'node:fs/promises';
import { cpus, platform, release } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { chromium } from 'playwright';

const output = process.argv[2] ?? 'artifacts/ad-01';
const trials = Number(process.argv[3] ?? 10);
if (!Number.isSafeInteger(trials) || trials < 1) throw new Error('Expected a positive trial count');

const scenarios = ['click-fast', 'click-32', 'click-80', 'click-130', 'task-40', 'task-75', 'split-frame'];
const categories = ['devtools.timeline', 'disabled-by-default-devtools.timeline', 'blink.user_timing',
  'latency', 'benchmark', 'toplevel'];

const html = `<!doctype html><meta charset="utf-8"><title>AD-01</title>
<button id="input">Run interaction</button><div id="result">0</div><script>
const observations = {};
const observers = [];
for (const [label, type, durationThreshold] of [
  ['event16', 'event', 16], ['eventDefault', 'event'], ['first-input', 'first-input'],
  ['longtask', 'longtask'], ['loaf', 'long-animation-frame'], ['mark', 'mark'], ['measure', 'measure']
]) {
  if (!PerformanceObserver.supportedEntryTypes.includes(type)) throw new Error('Unsupported: ' + type);
  const entries = observations[label] = [];
  function collect(items) {
    for (const entry of items) {
      const value = entry.toJSON();
      if (entry.scripts) value.scripts = entry.scripts.map(script => script.toJSON());
      entries.push(value);
    }
  }
  const observer = new PerformanceObserver(list => collect(list.getEntries()));
  observer.observe({ type, durationThreshold });
  observers.push(() => collect(observer.takeRecords()));
}
window.readObservations = () => {
  observers.forEach(drain => drain());
  return { timeOrigin: performance.timeOrigin, crossOriginIsolated, observations };
};
const result = document.querySelector('#result');
let current;
let revision = 0;
function spin(ms) {
  const start = performance.now();
  while (performance.now() - start < ms) {}
}
function work(part, ms, render = false) {
  const prefix = current.id + ':' + part;
  performance.mark(prefix + ':start');
  spin(ms);
  if (render) result.textContent = ++revision;
  performance.mark(prefix + ':end');
  performance.measure(prefix, prefix + ':start', prefix + ':end');
}
document.querySelector('#input').addEventListener('click', event => {
  if (!event.isTrusted) throw new Error('Expected browser input');
  work('handler', current.ms, current.ms > 0);
});
window.prepare = (id, scenario) => {
  current = { id, ms: Number(scenario.split('-')[1]) || 0 };
};
window.runTask = split => new Promise(resolve => {
  setTimeout(() => {
    if (split) {
      work('task', 32, true);
      requestAnimationFrame(() => { work('raf', 32, true); resolve(); });
    } else {
      work('task', current.ms);
      resolve();
    }
  }, 0);
});
</script>`;

const server = createServer((request, response) => {
  if (request.url === '/') response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(html);
  else response.writeHead(404).end();
});
await new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(0, '127.0.0.1', resolve);
});

let browser;
try {
  browser = await chromium.launch({ executablePath: process.env.AD01_CHROME_PATH, headless: true });
  const cdp = await browser.newBrowserCDPSession();
  const browserVersion = await cdp.send('Browser.getVersion');
  const traceEvents = [];
  cdp.on('Tracing.dataCollected', ({ value }) => traceEvents.push(...value));
  const traceComplete = new Promise(resolve => cdp.once('Tracing.tracingComplete', resolve));
  await cdp.send('Tracing.start', { traceConfig: { includedCategories: categories } });
  const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
  const pageErrors = [];
  page.on('pageerror', error => pageErrors.push(error.message));
  const cases = [];
  const documents = [];
  const url = `http://127.0.0.1:${server.address().port}/`;
  // Reload once per trial so that the fast click also exercises first-input.
  for (let trial = 1; trial <= trials; trial++) {
    await page.goto(url);
    await page.mouse.move(45, 18);
    await page.waitForTimeout(100);
    for (const scenario of scenarios) {
      const id = `ad01-${trial}-${scenario}`;
      await page.evaluate(([id, scenario]) => window.prepare(id, scenario), [id, scenario]);
      if (scenario.startsWith('click-')) await page.mouse.click(45, 18);
      else await page.evaluate(split => window.runTask(split), scenario === 'split-frame');
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      await page.waitForTimeout(65);
      cases.push({ id, scenario, trial });
    }
    // Let presentation callbacks and observer deliveries run before the next navigation.
    await page.waitForTimeout(150);
    documents.push({ trial, ...await page.evaluate(() => window.readObservations()) });
    if (pageErrors.length) throw new Error(pageErrors.join('\n'));
  }
  await cdp.send('Tracing.end');
  const { dataLossOccurred } = await traceComplete;
  if (dataLossOccurred || !traceEvents.length) throw new Error('Chrome trace was empty or dropped events');
  await mkdir(output, { recursive: true });
  await writeFile(join(output, 'observations.json'), JSON.stringify({
    browser: browserVersion, os: { platform: platform(), release: release(), cpu: cpus()[0]?.model },
    headless: true, viewport: { width: 800, height: 600 }, categories, cases, documents,
  }, null, 2));
  await writeFile(join(output, 'chrome-trace.json.gz'), gzipSync(JSON.stringify({ traceEvents })));
  console.log(`Captured ${cases.length} cases and ${traceEvents.length} trace events in ${output}`);
} finally {
  try { await browser?.close(); } finally { server.close(); }
}
