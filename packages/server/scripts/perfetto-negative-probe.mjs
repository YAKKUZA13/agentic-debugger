import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';
import { analyzeTrace } from '../src/perfetto.mjs';

const [perfettoPath, output = 'artifacts/mcp-a0/probe', earlierAdapter] = process.argv.slice(2);
assert(perfettoPath, 'Usage: node perfetto-negative-probe.mjs <perfetto> [output] [earlier adapter module]');
await mkdir(output, { recursive: true });
const storeDir = await mkdtemp(join(resolve(output), 'perfetto-negative-'));
const config = { perfettoPath, storeDir, offline: true };
const emptyPath = join(storeDir, 'empty-trace.json.gz');
const boundedPath = join(storeDir, 'bounded-trace.json.gz');
await writeFile(emptyPath, gzipSync(JSON.stringify({ traceEvents: [] })));
const markName = 'agentic-debugger-015d3917-63c0-4964-aa11-27dd9dfd0cb3';
const clockMarkers = [{ clockId: 'document-1', documentId: 'document-1', targetId: 'test-target',
  name: `${markName}-start`, endName: `${markName}-end`, captureStartNative: 0, captureEndNative: 5500 }];
const clocks = [{ clockId: 'document-1', nativeUnit: 'ms', status: 'unverified', method: 'synthetic-limit-fixture', captureStartNative: 0 }];
const traceEvents = [
  { pid: 1, tid: 1, ts: 0, name: 'process_name', ph: 'M', args: { name: 'Renderer' } },
  { pid: 1, tid: 1, ts: 0, name: 'thread_name', ph: 'M', args: { name: 'CrRendererMain' } },
  { pid: 1, tid: 1, ts: 1000000, name: `${markName}-start`, cat: 'blink.user_timing', ph: 'R', args: {} },
  ...Array.from({ length: 450 }, (_, index) => ({ pid: 1, tid: 1, ts: 1010000 + index * 12000,
    dur: 11000, name: 'RunTask', cat: 'disabled-by-default-devtools.timeline', ph: 'X', args: {} })),
  { pid: 1, tid: 1, ts: 6500000, name: `${markName}-end`, cat: 'blink.user_timing', ph: 'R', args: {} },
];
await writeFile(boundedPath, gzipSync(JSON.stringify({ traceEvents })));

async function outcomes(adapter) {
  const empty = await adapter(config, { tracePath: emptyPath, runId: 'run-empty' }).then(
    result => ({ status: 'accepted', slices: result.importSummary.sliceCount }), error => ({ status: error.code }));
  const bounded = await adapter(config, { tracePath: boundedPath, runId: 'run-bounded', clockMarkers, clocks });
  const coverage = bounded.coverage.find(item => item.sourceId === 'chrome-trace');
  return { empty, coverage, expectedRows: 450 };
}

const earlier = earlierAdapter ? await outcomes((await import(pathToFileURL(resolve(earlierAdapter)))).analyzeTrace) : undefined;
const current = await outcomes(analyzeTrace);
const result = { synthetic: true, ...(earlier ? { earlier } : {}), current };
const resultPath = join(storeDir, 'perfetto-negative-probe.json');
await writeFile(resultPath, JSON.stringify(result, null, 2));
console.log(JSON.stringify({ resultPath, ...result }, null, 2));
assert.equal(current.empty.status, 'TRACE_IMPORT_FAILED');
assert.equal(current.coverage.status, 'partial');
assert.equal(current.coverage.observedCount, 400);
assert.equal(current.coverage.droppedCount, undefined);
