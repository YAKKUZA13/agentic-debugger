import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { serveDemo } from './serve.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const artifacts = join(root, 'artifacts');
const output = join(artifacts, 'portability');
const packageName = 'agentic-browser-debugger';
const npmCli = process.env.npm_execpath;
assert.ok(npmCli, 'Run with npm run verify:consumer');
await mkdir(output, { recursive: true });

function node(args, cwd = root) {
  const result = spawnSync(process.execPath, args, { cwd, encoding: 'utf8', windowsHide: true });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  return result.stdout;
}

const [pack] = JSON.parse(node([npmCli, 'pack', '--ignore-scripts', '--json', '--pack-destination', artifacts]));
const files = pack.files.map(({ path }) => path).sort();
assert.deepEqual(files, ['LICENSE', 'README.md', 'dist/browser.d.ts', 'dist/browser.js', 'dist/core.d.ts', 'dist/core.js',
  'dist/index.d.ts', 'dist/index.js', 'dist/webmcp.d.ts', 'dist/webmcp.js', 'docs/browser-recorder.md', 'docs/research.md', 'examples/operation-report.mjs', 'package.json']);
const archive = join(artifacts, pack.filename);
const parent = await realpath(tmpdir());
const consumer = await mkdtemp(join(parent, 'agentic-debugger-consumer-'));
try {
  await writeFile(join(consumer, 'package.json'), JSON.stringify({ name: 'test-consumer', private: true, type: 'module' }));
  node([npmCli, 'install', archive, '--ignore-scripts', '--no-package-lock', '--no-audit', '--no-fund', '--offline'], consumer);
  const packageRoot = join(consumer, 'node_modules', packageName);
  const installed = JSON.parse(await readFile(join(packageRoot, 'package.json'), 'utf8'));
  assert.deepEqual(installed.dependencies ?? {}, {});
  await writeFile(join(consumer, 'check.ts'), `import { createDebugger, measurement, type Snapshot } from '${packageName}';
    const recorder = createDebugger({ app: 'isolated-consumer' });
    const operation = recorder.startOperation('search');
    operation.measure('results', measurement(0, 'count'));
    operation.finish();
    export const snapshot: Snapshot = recorder.snapshot();\n`);
  node([join(root, 'node_modules','typescript','bin','tsc'), '--target', 'ES2022', '--module', 'NodeNext',
    '--strict', 'check.ts'], consumer);
  node(['--input-type=module', '-e', `import assert from 'node:assert/strict';
    import { snapshot } from './check.js';
    assert.deepEqual(snapshot.operations[0].measurements.results,{status:'measured',value:0,unit:'count'});`], consumer);

  const catalog = await verifyCatalog(join(packageRoot, 'dist'));
  const operationReports = await verifyOperationReports(consumer);
  await writeFile(join(output, 'summary.json'), `${JSON.stringify({
    archive: { file: pack.filename, bytes: pack.size, shasum: pack.shasum, integrity: pack.integrity, files },
    catalog, operationReports,
  }, null, 2)}\n`);
  console.log(`PASS packed consumer, TypeScript, catalog scenarios, cancellation, and native WebMCP parity (${catalog.browser})`);
  console.log(`PASS operation report adapter from ${operationReports.source}: ${operationReports.cases.length} operations`);
} finally {
  const target = await realpath(consumer);
  if (dirname(target) === parent && basename(target).startsWith('agentic-debugger-consumer-')) {
    await rm(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

async function verifyCatalog(sdk) {
  const site = await serveDemo({ sdk });
  let browser;
  const config = { channel: 'chrome', executablePath: process.env.AGENTIC_DEBUGGER_CHROME };
  try {
    browser = await chromium.launch({ ...config, args: ['--enable-blink-features=WebMCP,WebMCPTesting'] });
    const version = browser.version();
    const page = await browser.newPage({ viewport: { width: 1220, height: 850 } });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(`${site.origin}/?webmcp=1`);
    await page.getByText('8 stocked parts', { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => typeof window.agenticDebugger), 'undefined');
    assert.deepEqual(await page.evaluate(async () => await document.modelContext.getTools()), []);
    await page.goto(`${site.origin}/?debug=1&webmcp=1`);
    await page.waitForFunction(async () => window.agenticDebugger?.snapshot().operations.some(row => row.state === 'completed')
      && (await document.modelContext.getTools()).length === 2);
    const initial = await page.evaluate(() => agenticDebugger.snapshot().operations[0]);

    async function run(scenario, query) {
      const previous = await page.evaluate(() => agenticDebugger.snapshot().operations[0].id);
      await page.getByLabel('Test scenario').selectOption(scenario);
      await page.getByRole('searchbox').fill(query);
      await page.getByRole('button', { name: 'Search', exact: true }).click();
      await page.waitForFunction(previous => agenticDebugger.snapshot().operations
        .some(row => row.id !== previous && row.state === 'completed' && row.id === agenticDebugger.snapshot().operations[0].id), previous);
      return page.evaluate(() => agenticDebugger.snapshot().operations[0]);
    }
    const network = await run('network', 'bracket');
    const render = await run('render', 'bracket');
    assert.ok(network.spans[0].durationMs >= 220 && network.spans[0].durationMs > network.spans[1].durationMs);
    assert.ok(render.spans[1].durationMs >= 160 && render.spans[1].durationMs > render.spans[0].durationMs);
    assert.equal(network.measurements['results.count'].value, render.measurements['results.count'].value);
    await page.waitForFunction(() => agenticDebugger.snapshot().signals.some(signal =>
      signal.name === 'browser.longtask' && signal.measurements.duration.value >= 160));
    await page.locator('#diagnostics').screenshot({ path: join(output, 'trace.png') });
    await page.screenshot({ path: join(output, 'catalog-desktop.png'), fullPage: true });
    const parity = await page.evaluate(async () => {
      const tools = await document.modelContext.getTools();
      const snapshotTool = tools.find(tool => tool.name === 'debug_get_snapshot');
      const operationTool = tools.find(tool => tool.name === 'debug_get_operation');
      const nativeRead = async (tool, args) => JSON.parse(await document.modelContext.executeTool(tool, args));
      document.querySelector('#refresh').click();
      const direct = agenticDebugger.snapshot({ operations: 8, signals: 32 });
      return { direct, visual: JSON.parse(document.querySelector('#report').textContent),
        native: await nativeRead(snapshotTool, {}),
        operation: await nativeRead(operationTool, { id: direct.operations[0].id }),
        invalid: await nativeRead(snapshotTool, { operations: null }) };
    });
    assert.deepEqual(parity.direct, parity.visual);
    assert.deepEqual(parity.direct, parity.native);
    assert.deepEqual(parity.direct.operations[0], parity.operation);
    assert.deepEqual(parity.invalid, { error: 'invalid_arguments' });
    assert.ok(!JSON.stringify(parity.direct).includes('/api/items'));
    assert.ok(!JSON.stringify(parity.direct).includes('bracket'));

    await page.getByLabel('Test scenario').selectOption('network');
    await page.getByRole('button', { name: 'Search', exact: true }).click();
    const running = await page.waitForFunction(() => agenticDebugger.snapshot().operations.find(row => row.state === 'running')?.id);
    const cancelledId = await running.jsonValue();
    await page.getByLabel('Test scenario').selectOption('normal');
    await page.getByRole('searchbox').fill('hinge');
    await page.getByRole('button', { name: 'Search', exact: true }).click();
    await page.getByText('Steel hinge', { exact: true }).waitFor();
    assert.equal(await page.evaluate(id => agenticDebugger.getOperation(id).state, cancelledId), 'cancelled');
    assert.deepEqual(errors, []);
    await page.context().close();
    await browser.close();

    browser = await chromium.launch({ ...config, args: ['--disable-blink-features=WebMCP,WebMCPTesting'] });
    const mobile = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    await mobile.goto(`${site.origin}/?debug=1&webmcp=1`);
    await mobile.getByText('8 stocked parts', { exact: true }).waitFor();
    assert.equal(await mobile.evaluate(() => typeof document.modelContext), 'undefined');
    assert.equal(await mobile.evaluate(() => agenticDebugger.snapshot().operations[0].state), 'completed');
    assert.ok(await mobile.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await mobile.screenshot({ path: join(output, 'catalog-mobile.png'), fullPage: true });
    await mobile.context().close();
    return { browser: version, initial, network, render, snapshot: parity.direct, cancelledId,
      checks: { rendererLongTask: true, matchingReaders: 3, noWebMcpFallback: true, noQueryOrResourceUrl: true } };
  } finally {
    try { await browser?.close(); } finally { await site.close(); }
  }
}

async function verifyOperationReports(consumer) {
  const source = process.env.AGENTIC_DEBUGGER_OPERATION_REPORTS ?? join(root, 'test', 'fixtures', 'operation-reports.json');
  await copyFile(join(consumer, 'node_modules', 'agentic-browser-debugger', 'examples', 'operation-report.mjs'), join(consumer, 'operation-report.mjs'));
  const run = `import assert from 'node:assert/strict';
    import { readFileSync } from 'node:fs';
    import { importOperationReport } from './operation-report.mjs';
    const { reports } = JSON.parse(readFileSync(process.argv[1], 'utf8'));
    const cases = reports.map(parent => {
      const { originalOperationId, snapshot } = importOperationReport(parent);
      assert.equal(originalOperationId,parent.operationId);
      const [operation] = snapshot.operations;
      assert.equal(operation.state,parent.outcome);
      assert.equal(operation.durationMs,parent.timeline.settledAt-parent.timeline.startedAt);
      assert.equal(operation.measurements['input.toFrame'].status,parent.input.inputToFrameMs.status);
      if (parent.input.inputToFrameMs.status==='measured') assert.equal(operation.measurements['input.toFrame'].value,parent.input.inputToFrameMs.value);
      if (parent.pipeline==='sync') assert.equal(operation.measurements['worker.output'].status,'not-applicable');
      return { originalOperationId, operation };
    });
    assert.ok(cases.some(row=>row.operation.state==='cancelled'));
    assert.ok(cases.some(row=>row.operation.measurements['worker.output'].status==='measured'));
    assert.ok(cases.some(row=>row.operation.measurements['worker.output'].status==='not-applicable'));
    console.log(JSON.stringify(cases));`;
  return { source: process.env.AGENTIC_DEBUGGER_OPERATION_REPORTS ? 'external operation reports' : 'synthetic operation reports',
    cases: JSON.parse(node(['--input-type=module', '-e', run, resolve(source)], consumer)) };
}
