import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, mkdtemp, stat, writeFile } from 'node:fs/promises';
import { arch, cpus, platform, release } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { parseArgs } from 'node:util';
import { createGzip } from 'node:zlib';
import { analyzeTrace } from '../packages/server/src/perfetto.mjs';

const { values } = parseArgs({
  options: {
    'perfetto-path': { type: 'string' },
    output: { type: 'string', default: 'artifacts/research/trace-scale' },
  },
});
if (!values['perfetto-path']) throw new Error('Provide --perfetto-path for the locally verified native trace processor.');

const output = resolve(values.output);
await mkdir(output, { recursive: true });
const session = await mkdtemp(join(output, 'synthetic-'));
const repetitions = 5;
const warmups = 1;
const sizes = [100_000, 1_000_000];
const config = { offline: true, perfettoPath: values['perfetto-path'] };

function* traceChunks(count) {
  const pid = 1;
  const tid = 1;
  const thread = JSON.stringify({ ph: 'M', name: 'thread_name', pid, tid, args: { name: 'CrRendererMain' } });
  yield `{"traceEvents":[${thread}`;
  for (let first = 0; first < count; first += 1000) {
    let chunk = '';
    for (let index = first; index < Math.min(first + 1000, count); index++) {
      chunk += `,{"name":"matched-synthetic-interval","cat":"pilot","ph":"X","pid":${pid},"tid":${tid},"ts":${index * 100},"dur":40}`;
    }
    yield chunk;
  }
  yield ']}';
}

async function observe(input) {
  const start = performance.now();
  const parentRssBeforeBytes = process.memoryUsage.rss();
  try {
    const result = await analyzeTrace(config, { tracePath: input.path, runId: `run-synthetic-${input.events}` });
    const countsMatch = result.importSummary.sliceCount === input.events;
    return {
      status: countsMatch ? 'succeeded' : 'failed', ...(countsMatch ? {} : { errorCode: 'UNEXPECTED_SLICE_COUNT' }),
      wallMs: performance.now() - start, parentRssBeforeBytes, parentRssAfterBytes: process.memoryUsage.rss(),
      nativeTimedSegmentMs: result.importSummary.wallMs, perfettoVersion: result.version,
      sqlVersion: result.importSummary.sqlVersion, sliceCount: result.importSummary.sliceCount,
    };
  } catch (error) {
    return {
      status: 'failed', wallMs: performance.now() - start,
      parentRssBeforeBytes, parentRssAfterBytes: process.memoryUsage.rss(),
      errorCode: /^[A-Z_]{1,40}$/.test(error.code) ? error.code : 'IMPORT_FAILED',
    };
  }
}

const inputs = [];
for (const events of sizes) {
  const file = `synthetic-${events}.json.gz`;
  const path = join(session, file);
  let expandedBytes = 0;
  const counted = function* () {
    for (const chunk of traceChunks(events)) {
      expandedBytes += Buffer.byteLength(chunk);
      yield chunk;
    }
  };
  await pipeline(Readable.from(counted()), createGzip(), createWriteStream(path, { mode: 0o600, flags: 'wx' }));
  const checksum = createHash('sha256');
  for await (const chunk of createReadStream(path)) checksum.update(chunk);
  inputs.push({ events, file, path, expandedBytes, compressedBytes: (await stat(path)).size, sha256: checksum.digest('hex'), attempts: [], warmup: [] });
}

for (const input of inputs) for (let i = 0; i < warmups; i++) input.warmup.push(await observe(input));
for (let i = 0; i < repetitions; i++) {
  for (const input of (i % 2 ? [...inputs].reverse() : inputs)) input.attempts.push({ repetition: i, ...await observe(input) });
}
const records = inputs.map(({ path: _path, ...input }) => {
  const succeeded = input.attempts.filter(item => item.status === 'succeeded');
  const median = values => values.length ? values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)] : null;
  return {
    ...input, succeeded: succeeded.length,
    medianWallMs: median(succeeded.map(item => item.wallMs)),
    medianNativeTimedSegmentMs: median(succeeded.map(item => item.nativeTimedSegmentMs)),
  };
});

const raw = join(session, 'scale.json');
await writeFile(raw, `${JSON.stringify({
  schemaVersion: 1,
  environment: { node: process.version, os: platform(), release: release(), arch: arch(), cpu: cpus()[0]?.model },
  protocol: {
    dataset: 'synthetic Chrome JSON duration events, one process, one thread, no Chrome fidelity inference',
    repetitions, warmups, order: 'alternating batch size',
    wallMs: 'gzip validation plus native version probe, trace import and bounded SQL query',
    nativeTimedSegmentMs: 'Perfetto child import and bounded fixed SQL query (including parent CSV decoding)',
    memory: 'parent Node RSS before and after each operation; no process-tree peak',
  },
  records,
}, null, 2)}\n`);
console.log(JSON.stringify({ raw: relative(process.cwd(), raw), sizes: records.map(({ events, succeeded }) => ({ events, succeeded })) }));
if (records.some(record => record.succeeded !== repetitions || record.warmup.some(item => item.status !== 'succeeded'))) process.exitCode = 1;
