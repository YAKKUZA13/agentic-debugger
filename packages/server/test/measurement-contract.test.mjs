import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { z } from 'zod';
import { findDevTools } from '../src/browser.mjs';
import { analyze } from '../src/analysis/index.mjs';
import { metricCatalog, metricDefinition } from '../src/analysis/metric-registry.mjs';
import { normalizeEvidence } from '../src/evidence/index.mjs';
import * as contracts from '../src/evidence/measurement-contract.mjs';
import schema from '../src/evidence/measurement-v1.schema.json' with { type: 'json' };

test('measurement v1 freezes the runtime contract and accounts for every report metric', () => {
  const definitions = Object.fromEntries(Object.entries(contracts).map(([name, shape]) => {
    const { $schema, ...definition } = z.toJSONSchema(shape);
    return [name.replace(/Schema$/, ''), definition];
  }));
  assert.deepEqual(schema.$defs, definitions);
  const catalog = contracts.metricCatalogSchema.parse(metricCatalog());
  const ids = new Set(catalog.metrics.map(item => item.metricId));
  assert.equal(ids.size, catalog.metrics.length);
  const runId = 'run-catalog';
  const report = analyze({ runId, status: 'completed', durationMs: 5 }, normalizeEvidence({ runId }));
  for (const [id, metric] of Object.entries(report.metrics)) {
    const entry = catalog.metrics.find(item => item.metricId === id);
    assert.equal(entry?.unit, metric.unit, id);
    assert.equal(entry.verification, metricDefinition(id) ? 'registered' : 'not-verifiable');
  }
  assert.equal(contracts.measurementWindowSchema.safeParse({
    runId, windowId: 'window-render', kind: 'phase', definition: 'render-update',
    phaseId: 'render', iteration: 0, clockId: 'browser', startMs: 8, endMs: 6,
  }).success, false);
});

test('stdio discovery distinguishes registered metrics from local capture availability', async context => {
  const directory = await mkdtemp(join(tmpdir(), 'debugger-contracts-'));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const cli = fileURLToPath(new URL('../dist/cli.mjs', import.meta.url));
  const client = new Client({ name: 'contracts-probe', version: '1.0.0' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [cli, '--offline', '--store-dir', directory, '--chrome-path', join(directory, 'missing-chrome')],
    stderr: 'pipe',
  });
  await client.connect(transport, { timeout: 5000 });
  try {
    assert.equal(client.getServerVersion().name, 'agentic-debugger');
    const { tools } = await client.listTools();
    assert.match(tools.find(tool => tool.name === 'debug_compare').description, /registered v2/);
    assert.match(tools.find(tool => tool.name === 'debug_memory').description, /if local prerequisites are met/);
    assert.ok(tools.every(tool => tool.inputSchema && tool.outputSchema));
    const build = tools.find(tool => tool.name === 'debug_connect').inputSchema.properties.build;
    assert.deepEqual(build.required, ['revision', 'assetManifestSha256']);
    const armBuildIds = tools.find(tool => tool.name === 'debug_criteria').inputSchema.properties.plan.properties.armBuildIds;
    assert.deepEqual(armBuildIds.required, ['baseline', 'current']);
    const { resources } = await client.listResources();
    assert.ok(resources.some(resource => resource.uri === 'debug://capabilities'));
    const result = await client.callTool({ name: 'debug_capabilities', arguments: {} });
    assert.ok(!result.isError);
    assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 32 * 1024);
    const capabilities = result.structuredContent;
    const resource = await client.readResource({ uri: 'debug://capabilities' });
    assert.deepEqual(JSON.parse(resource.contents[0].text), capabilities);
    assert.deepEqual(capabilities.modes, []);
    assert.equal(capabilities.backends.cdpTrace.status, 'unavailable');
    const traceProfiles = capabilities.backends.cdpTrace.profiles;
    assert.equal(traceProfiles['cdp-full'].totalInputBytes, 96 * 1024 * 1024);
    assert.ok(traceProfiles['trace-layout-v1'].categories.includes('devtools.timeline'));
    assert.equal(traceProfiles['trace-layout-v1'].gpuSampling, false);
    assert.ok(tools.find(tool => tool.name === 'debug_record').inputSchema.properties.capture.enum.includes('trace-layout-v1'));
    assert.equal(capabilities.backends.chrome.status, 'missing');
    assert.equal(capabilities.backends.cdpMemory.status, 'unavailable');
    assert.equal(capabilities.backends.browserRaf.status, 'unavailable');
    assert.match(capabilities.backends.browserRaf.provenance, /scenario\.measurement\.frames/);
    const record = tools.find(tool => tool.name === 'debug_record');
    assert.deepEqual(record.inputSchema.properties.scenario.properties.measurement.properties.frames.properties.sampleEvery.default, 1);
    const upstream = findDevTools();
    assert.equal(capabilities.backends.devtools.version, upstream?.version);
    const catalog = contracts.metricCatalogSchema.parse(capabilities.metricCatalog);
    const registered = catalog.metrics.filter(metric => metric.verification === 'registered');
    assert.deepEqual(registered.map(item => item.metricId),
      ['network.duration.max', 'network.httpError.count', 'cpu.sample.weight',
        'frame.raf.interval.p50', 'frame.raf.interval.p95', 'frame.raf.interval.p99', 'frame.raf.interval.max',
        'frame.raf.interval.count', 'frame.raf.rate', 'frame.raf.overThreshold.count',
        'runtime.pageError.count', 'tasks.longMain.count', 'tasks.longMain.total', 'tasks.longMain.max',
        'interaction.duration.median', 'interaction.duration.max', 'interaction.inputDelay.median', 'interaction.inputDelay.max',
        'interaction.processing.median', 'interaction.processing.max',
        'interaction.presentationDelayEstimate.median', 'interaction.presentationDelayEstimate.max',
        'scenario.duration', 'phase.PHASE_ID.duration.median']);
    assert.ok(registered.every(item => item.captureStatus === 'unavailable' && item.reason));
    assert.ok(catalog.metrics.some(item => item.metricId === 'scenario.duration.median' && item.verification === 'not-verifiable'));
  } finally { await client.close(); }
});
