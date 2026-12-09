import { buildBindingSchema, buildTrust } from '../evidence/build-identity.mjs';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, link, lstat, mkdir, open, readdir, realpath, rename, rmdir, statfs, unlink } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { cpuArtifactId, cpuProfileByteLimit, cpuProfileFile, cpuSource } from '../cpu-profile.mjs';
import { assertAttemptContract } from '../analysis/criteria.mjs';
import {
  canonicalJson, evidenceError, hashBytes, normalizeEvidence, publicObservation, semanticHash,
  validatePersistedEvidence, validatePersistedReport,
} from '../evidence/index.mjs';
import { captureModes, isDirectTrace, tracePartialName } from '../trace-capture.mjs';
import { allocationMetadataSchema, memoryArtifactId, memorySampleLimit, memorySnapshotLimit, memoryStages, memoryVersion } from '../memory-contract.mjs';
import { checkJournalEvent, experimentState, journalEvent, journalResponse, maxResearchEvents,
  researchActionSchema, researchEventBytes } from './research.mjs';
import { armSchedule, campaignState } from './campaign.mjs';

const MiB = 1024 * 1024;
const traceLimit = 128 * MiB;
const evidenceLimit = 32 * MiB;
const jsonLimit = 4 * MiB;
const defaultRetentionMs = 7 * 24 * 60 * 60 * 1000;
const directories = ['runs', 'scenarios', 'comparisons', 'verifications', 'attestations', 'criteria', 'criteria-attempts', 'research', 'exports', 'sessions', 'memory', 'tmp'];
const runStates = new Set(['completed', 'partial', 'failed', 'cancelled', 'interrupted']);
const runIdPattern = /^run-[a-f0-9-]{36}$/;
const digestPattern = /^[a-f0-9]{64}$/;
const journalFilename = sequence => `${String(sequence).padStart(6, '0')}.json`;

function isWithin(parent, target) {
  const child = relative(parent, target);
  return child !== '..' && !child.startsWith(`..${sep}`) && !isAbsolute(child);
}

function artifactError(message = 'Artifact path or content could not be verified') {
  return evidenceError('UNSAFE_ARTIFACT', message);
}

function validateId(id, prefix) {
  const suffix = typeof id === 'string' && id.startsWith(`${prefix}-`) ? id.slice(prefix.length + 1) : '';
  if (!(prefix === 'run' ? runIdPattern.test(id) : digestPattern.test(suffix))) {
    throw evidenceError('INVALID_ARGUMENT', 'Invalid artifact identifier');
  }
  return id;
}

async function exists(path) {
  try {
    return await lstat(path);
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  }
}

function isAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code !== 'ESRCH';
  }
}

const traceReasons = ['disk-quota', 'disk-headroom', 'spool-limit', 'stream-limit', 'buffer-pressure',
  'buffer-data-loss', 'unsupported-category', 'category-probe-unavailable', 'invalid-json-or-gzip', 'invalid-stream',
  'phase-timeout', 'upstream-disconnect', 'cancelled', 'invalid-artifact', 'stream-io', 'capture-failure'];
const tracePhases = ['resetAndWarmup', 'prepare', 'start', 'workload', 'finalize', 'streamDrainAndGzip', 'validate', 'commit', 'closeStream',
  'validateGzip', 'resolveBinary', 'nativeImportAndQuery', 'parseRows'];

function safeTraceDiagnostics(data) {
  const count = key => Number.isSafeInteger(data[key]) && data[key] >= 0 ? data[key] : undefined;
  return {
    status: ['complete', 'partial', 'unavailable'].includes(data.status) ? data.status : undefined,
    errorCode: /^[A-Z][A-Z_]{3,30}$/.test(data.errorCode) ? data.errorCode : undefined,
    failedPhase: tracePhases.includes(data.failedPhase) || data.failedPhase === 'stream' ? data.failedPhase : undefined,
    reason: traceReasons.includes(data.reason) ? data.reason : undefined,
    windowEnd: ['workload-end', 'duration-limit', 'buffer-pressure', 'cancelled', 'upstream-disconnect'].includes(data.windowEnd) ? data.windowEnd : undefined,
    activeMs: Number.isFinite(data.activeMs) && data.activeMs >= 0 ? data.activeMs : undefined,
    compressedBytes: count('compressedBytes'), peakServerRssBytes: count('peakServerRssBytes'),
    peakChildRssBytes: count('peakChildRssBytes'),
    childRssMethod: data.childRssMethod === 'linux-proc-vmrss-100ms' ? data.childRssMethod : undefined,
    peakReportedBufferEvents: count('peakReportedBufferEvents'),
    peakBufferFraction: Number.isFinite(data.peakBufferFraction) && data.peakBufferFraction >= 0 ? data.peakBufferFraction : undefined,
    phaseMs: Object.fromEntries(tracePhases.filter(name => Number.isFinite(data.phaseMs?.[name]) && data.phaseMs[name] >= 0)
      .map(name => [name, data.phaseMs[name]])),
    streamBytes: count('streamBytes'), eventCount: count('eventCount'), readCalls: count('readCalls'), sliceCount: count('sliceCount'),
  };
}

export function publicManifest(run) {
  const assertionKinds = new Set(['visible', 'textVisible', 'elementCount', 'urlMatches', 'urlMatchesPath', 'noPageErrors', 'appMeasurement']);
  const outcome = ({ id, kind, status, passed }) => ({
    id: typeof id === 'string' ? `ref-${semanticHash(id).slice(0, 16)}` : undefined,
    kind: assertionKinds.has(kind) ? kind : undefined,
    status: ['passed', 'failed', 'pass', 'fail', 'cancelled', 'inconclusive', 'skipped'].includes(status) ? status : undefined,
    passed: typeof passed === 'boolean' ? passed : undefined,
  });
  return {
    schemaVersion: 1,
    runId: run.runId,
    scenarioId: run.scenarioId,
    scenarioHash: run.scenarioHash,
    status: run.status,
    ...(captureModes.includes(run.captureMode) ? { captureMode: run.captureMode } : {}),
    ...(run.buildBinding ? { buildIdentity: {
      ...run.buildBinding, trust: buildTrust(run.buildBinding), provenance: 'owner-approved-http-attestation-v1',
    }, ...(run.experiment && { experiment: run.experiment }) } : run.revision ? { buildIdentity: { trust: 'declared' } } : {}),
    createdAt: run.createdAt,
    completedAt: run.completedAt,
    assertions: run.assertions.map(outcome),
    steps: run.steps.map(outcome),
    ...(Number.isFinite(run.durationMs) ? { durationMs: run.durationMs } : {}),
    ...(isDirectTrace(run.captureMode) && run.traceCapture && {
      traceCapture: safeTraceDiagnostics(run.traceCapture),
    }),
    ...(isDirectTrace(run.captureMode) && run.traceImport && {
      traceImport: safeTraceDiagnostics(run.traceImport),
    }),
    artifacts: run.artifacts.map(({ id, kind, bytes, sha256, private: raw }) => ({ id, kind, bytes, ...(raw ? {} : { sha256 }) })),
  };
}

function validateBuildCommitment(run) {
  if (run.schemaVersion !== 2 && run.buildBinding === undefined && run.manifestHash === undefined) return;
  const { manifestHash, ...content } = run;
  if (!buildBindingSchema.safeParse(run.buildBinding).success || manifestHash !== semanticHash(content) ||
      run.revision !== run.buildBinding.pin.descriptor.revision) throw artifactError('Invalid build binding');
}

function validateManifest(run, expectedId) {
  if (!run || ![1, 2].includes(run.schemaVersion) || run.runId !== expectedId ||
      !runStates.has(run.status) || !Array.isArray(run.artifacts) ||
      !Array.isArray(run.assertions) || !Array.isArray(run.steps) ||
      !Number.isFinite(Date.parse(run.createdAt)) || !Number.isFinite(Date.parse(run.completedAt))) {
    throw artifactError('Invalid or unfinished run manifest');
  }
  validateBuildCommitment(run);
  for (const artifact of run.artifacts) {
    const file = { trace: 'trace.json.gz', evidence: 'normalized.json', 'cpu-profile': cpuProfileFile }[artifact.kind];
    const limit = artifact.kind === 'trace' ? traceLimit : artifact.kind === 'cpu-profile' ? cpuProfileByteLimit : evidenceLimit;
    if (!file || file !== artifact.file || !digestPattern.test(artifact.sha256) ||
        !Number.isSafeInteger(artifact.bytes) || artifact.bytes < 1 ||
        artifact.bytes > limit) {
      throw artifactError('Invalid artifact manifest entry');
    }
    validateId(artifact.id, 'artifact');
  }
  return run;
}

export class ArtifactStore {
  #root;
  #readOnly;
  #quotaBytes;
  #retentionMs;
  #allowRaw;
  #lock;
  #writes = Promise.resolve();
  #closing = false;

  constructor(root, { readOnly = false, quotaBytes = 2048 * MiB, retentionMs = defaultRetentionMs, allowRaw = false } = {}) {
    if (!Number.isSafeInteger(quotaBytes) || quotaBytes < 1 ||
        !Number.isSafeInteger(retentionMs) || retentionMs < 0) {
      throw evidenceError('INVALID_ARGUMENT', 'Invalid store quota or retention');
    }
    this.#root = root;
    this.#readOnly = readOnly;
    this.#quotaBytes = quotaBytes;
    this.#retentionMs = retentionMs;
    this.#allowRaw = allowRaw;
  }

  static async open(directory, options = {}) {
    const root = resolve(directory);
    if (!options.readOnly) await mkdir(root, { recursive: true, mode: 0o700 });
    const stat = await lstat(root);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw artifactError('Store must be a real directory');
    const store = new ArtifactStore(await realpath(root), options);
    if (options.readOnly) return store;
    try {
      await store.#claim();
      for (const name of directories) await store.#makeDirectory(join(store.#root, name));
      await store.#recover();
      await store.#maintainMemory();
      await store.#retain();
      await store.#refreshIndex();
      return store;
    } catch (error) {
      await store.close();
      throw error;
    }
  }

  async #guard(path, { optional = false, directory = false } = {}) {
    if (!isWithin(this.#root, path)) throw artifactError();
    const root = await exists(this.#root);
    if (!root?.isDirectory() || root.isSymbolicLink() || await realpath(this.#root) !== this.#root) throw artifactError();
    const parts = relative(this.#root, path).split(sep).filter(Boolean);
    let active = this.#root;
    for (const [index, part] of parts.entries()) {
      active = join(active, part);
      const stat = await exists(active);
      const leaf = index === parts.length - 1;
      if (!stat && optional && leaf) return undefined;
      if (!stat) throw Object.assign(new Error('Store entry was not found'), { code: 'ENOENT' });
      if (stat.isSymbolicLink() || (!leaf || directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1)) {
        throw artifactError();
      }
      if (leaf) return stat;
    }
    return root;
  }

  async #makeDirectory(path) {
    await this.#guard(dirname(path), { directory: true });
    if (!await this.#guard(path, { optional: true, directory: true })) await mkdir(path, { mode: 0o700 });
    await this.#guard(path, { directory: true });
  }

  async #openRead(path, limit) {
    const before = await this.#guard(path);
    const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const after = await file.stat();
      if (!after.isFile() || after.nlink !== 1 || before.ino !== after.ino || before.dev !== after.dev ||
          after.size > limit || after.size < 1) throw artifactError('Artifact exceeds size bounds or changed during open');
      return { file, stat: after };
    } catch (error) {
      await file.close();
      throw error;
    }
  }

  async #readJson(path, limit = jsonLimit, expectedHash) {
    const { file, stat } = await this.#openRead(path, limit);
    try {
      const bytes = Buffer.alloc(stat.size + 1);
      const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
      if (bytesRead !== stat.size) throw artifactError('Artifact changed while reading');
      const data = bytes.subarray(0, bytesRead);
      if (expectedHash && hashBytes(data) !== expectedHash) throw artifactError('Artifact hash mismatch');
      try {
        return JSON.parse(data.toString('utf8'));
      } catch {
        throw artifactError('Invalid JSON artifact');
      }
    } finally {
      await file.close();
    }
  }

  async #digest(path, limit, gzip = false) {
    const { file, stat } = await this.#openRead(path, limit);
    try {
      if (gzip) {
        const header = Buffer.alloc(3);
        const { bytesRead } = await file.read(header, 0, 3, 0);
        if (bytesRead !== 3 || !header.equals(Buffer.from([0x1f, 0x8b, 8]))) throw artifactError('Trace is not a gzip file');
      }
      const digest = createHash('sha256');
      let bytes = 0;
      for await (const chunk of file.createReadStream({ start: 0, end: stat.size, autoClose: false })) {
        bytes += chunk.length;
        if (bytes > stat.size) throw artifactError('Artifact grew while reading');
        digest.update(chunk);
      }
      if (bytes !== stat.size) throw artifactError('Artifact changed while reading');
      return { bytes, sha256: digest.digest('hex') };
    } finally {
      await file.close();
    }
  }

  async #writeJson(path, value, { replace = false, limit = jsonLimit, ignoreQuota = false } = {}) {
    const body = Buffer.from(canonicalJson(value), 'utf8');
    if (body.length > limit) throw evidenceError('LIMIT_EXCEEDED', 'JSON artifact is too large');
    await this.#guard(dirname(path), { directory: true });
    const original = await this.#guard(path, { optional: true });
    if (original && !replace) throw evidenceError('CONFLICT', 'Artifact already exists');
    if (!ignoreQuota) await this.#checkQuota(body.length);
    const temporary = join(dirname(path), `.tmp-${randomUUID()}`);
    const file = await open(temporary, 'wx', 0o600);
    try {
      try {
        await file.writeFile(body);
        await file.sync();
      } finally {
        await file.close();
      }
      await this.#guard(dirname(path), { directory: true });
      await this.#guard(path, { optional: true });
      await rename(temporary, path);
    } finally {
      await unlink(temporary).catch(error => {
        if (error.code !== 'ENOENT') throw error;
      });
    }
    return { bytes: body.length, sha256: hashBytes(body) };
  }

  async #claim() {
    const lockPath = join(this.#root, 'writer.lock');
    const temporary = join(this.#root, `.lock-${randomUUID()}`);
    const claimed = { pid: process.pid, token: randomUUID() };
    await this.#writeJson(temporary, claimed, { ignoreQuota: true });
    try {
      try {
        await link(temporary, lockPath);
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        let current;
        try {
          current = await this.#readJson(lockPath, 1024);
        } catch {
          throw evidenceError('BUSY', 'Store has an unverifiable writer lock');
        }
        if (isAlive(current.pid)) throw evidenceError('BUSY', 'Store already has a writer');
        const recovery = join(this.#root, 'writer-recovery');
        try {
          await mkdir(recovery, { mode: 0o700 });
        } catch (recoveryError) {
          if (recoveryError.code === 'EEXIST') throw evidenceError('BUSY', 'Another process is recovering the store lock');
          throw recoveryError;
        }
        try {
          const latest = await this.#readJson(lockPath, 1024);
          if (latest.token !== current.token) throw evidenceError('BUSY', 'Store writer lock changed');
          await unlink(lockPath);
          try {
            await link(temporary, lockPath);
          } catch (retryError) {
            if (retryError.code === 'EEXIST') throw evidenceError('BUSY', 'Another process acquired the store');
            throw retryError;
          }
        } finally {
          await rmdir(recovery);
        }
      }
      this.#lock = claimed;
    } finally {
      await unlink(temporary);
    }
  }

  #mutate(task) {
    if (this.#readOnly || this.#closing) throw evidenceError('UNSUPPORTED_CAPABILITY', 'Store is read-only or closed');
    const result = this.#writes.then(task);
    this.#writes = result.catch(() => {});
    return result;
  }

  async #entries(path) {
    try {
      await this.#guard(path, { directory: true });
      return await readdir(path, { withFileTypes: true });
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw error;
    }
  }

  async #size(path) {
    let total = 0;
    for (const entry of await this.#entries(path)) {
      if (entry.isSymbolicLink()) continue;
      const child = join(path, entry.name);
      if (entry.isDirectory()) total += await this.#size(child);
      else if (entry.isFile()) total += (await this.#guard(child, { optional: true }))?.size ?? 0;
    }
    return total;
  }

  async #checkQuota(bytes) {
    if (await this.#size(this.#root) + bytes > this.#quotaBytes) {
      throw evidenceError('LIMIT_EXCEEDED', 'Store quota exceeded');
    }
  }

  async #recover() {
    for (const entry of await this.#entries(join(this.#root, 'runs'))) {
      if (!entry.isDirectory() || !runIdPattern.test(entry.name)) continue;
      const path = join(this.#root, 'runs', entry.name, 'manifest.json');
      let run;
      try {
        run = await this.#readJson(path);
      } catch (error) {
        if (['ENOENT', 'UNSAFE_ARTIFACT'].includes(error.code)) continue;
        throw error;
      }
      if (run.runId === entry.name && [1, 2].includes(run.schemaVersion) && run.status === 'recording') {
        try { validateBuildCommitment(run); } catch { continue; }
        if (isDirectTrace(run.captureMode)) {
          for (const candidate of await this.#entries(dirname(path))) {
            if (candidate.isFile() && /^\.tmp-[a-f0-9-]{36}$/.test(candidate.name)) {
              const staged = join(dirname(path), candidate.name);
              await this.#guard(staged);
              await unlink(staged);
            }
          }
        }
        const interrupted = {
          ...run, status: 'interrupted', completedAt: new Date().toISOString(),
          reason: 'Previous writer stopped before run finalization',
        };
        if (run.buildBinding) {
          delete interrupted.manifestHash;
          interrupted.manifestHash = semanticHash(interrupted);
        }
        await this.#writeJson(path, interrupted, { replace: true, ignoreQuota: true });
      }
    }
  }

  async #retain() {
    const pinned = new Set();
    for (const entry of await this.#entries(join(this.#root, 'comparisons'))) {
      if (!entry.isFile() || !/^comparison-[a-f0-9]{64}\.json$/.test(entry.name)) continue;
      try {
        const comparison = await this.#readJson(join(this.#root, 'comparisons', entry.name));
        for (const id of [...comparison.baselineRunIds, ...comparison.currentRunIds]) pinned.add(id);
      } catch {
        // A corrupt comparison cannot prove that a run is unreferenced.
        return;
      }
    }
    const cutoff = Date.now() - this.#retentionMs;
    for (const run of await this.#listRuns()) {
      if (pinned.has(run.runId) || Date.parse(run.completedAt) >= cutoff || run.status === 'interrupted') continue;
      await this.#deleteKnownRun(run.runId);
    }
  }

  async #deleteKnownRun(runId) {
    const path = this.#runPath(runId);
    const knownFile = /^(manifest\.json|trace\.json\.gz|normalized\.json|\.tmp-[a-f0-9-]{36})$/;
    const entries = await this.#entries(path);
    const reports = await this.#entries(join(path, 'reports'));
    if (!entries.every(entry => entry.isFile() && (knownFile.test(entry.name) || entry.name === tracePartialName) || entry.isDirectory() && entry.name === 'reports') ||
        !reports.every(entry => entry.isFile() && /^report-[a-f0-9]{64}\.json$/.test(entry.name))) return;
    for (const entry of reports) {
      const file = join(path, 'reports', entry.name);
      await this.#guard(file);
      await unlink(file);
    }
    if (entries.some(entry => entry.name === 'reports')) await rmdir(join(path, 'reports'));
    for (const entry of entries.filter(item => item.isFile())) {
      const file = join(path, entry.name);
      await this.#guard(file);
      await unlink(file);
    }
    await rmdir(path);
  }

  #runPath(runId) {
    return join(this.#root, 'runs', validateId(runId, 'run'));
  }

  async #listRuns() {
    const runs = [];
    for (const entry of await this.#entries(join(this.#root, 'runs'))) {
      if (!entry.isDirectory() || !runIdPattern.test(entry.name)) continue;
      try {
        runs.push(await this.getRun(entry.name));
      } catch (error) {
        if (!['RUN_NOT_FOUND', 'UNSAFE_ARTIFACT', 'INVALID_ARGUMENT'].includes(error.code)) throw error;
      }
    }
    return runs.sort((a, b) => b.completedAt.localeCompare(a.completedAt) || a.runId.localeCompare(b.runId));
  }

  async #refreshIndex() {
    try {
      await this.#writeJson(join(this.#root, 'index.json'), await this.index(), { replace: true });
    } catch (error) {
      if (error.code !== 'LIMIT_EXCEEDED') throw error;
    }
  }

  async index() {
    const runs = await this.#listRuns();
    const entries = [];
    for (const { runId, status, completedAt } of runs.slice(0, 50)) {
      const reports = await this.#entries(join(this.#runPath(runId), 'reports'));
      const reportCount = reports.filter(item => item.isFile() && /^report-[a-f0-9]{64}\.json$/.test(item.name)).length;
      entries.push({ runId, status, completedAt, reportCount });
    }
    return { schemaVersion: 1, total: runs.length, runs: entries, truncated: runs.length > entries.length };
  }

  saveScenario(scenario) {
    return this.#mutate(async () => {
      const scenarioHash = semanticHash(scenario);
      const scenarioId = `scenario-${scenarioHash}`;
      const path = join(this.#root, 'scenarios', `${scenarioId}.json`);
      const value = { schemaVersion: 1, scenarioId, scenarioHash, scenario };
      if (await this.#guard(path, { optional: true })) return this.getScenario(scenarioId);
      await this.#writeJson(path, value);
      return value;
    });
  }

  async getScenario(scenarioId) {
    const path = join(this.#root, 'scenarios', `${validateId(scenarioId, 'scenario')}.json`);
    try {
      const value = await this.#readJson(path);
      if (value.scenarioId !== scenarioId || value.scenarioHash !== semanticHash(value.scenario) ||
          scenarioId !== `scenario-${value.scenarioHash}`) throw artifactError('Scenario hash mismatch');
      return value;
    } catch (error) {
      if (error.code === 'ENOENT') throw evidenceError('ARTIFACT_NOT_FOUND', 'Scenario was not found');
      throw error;
    }
  }

  async scenarioCaptureModes(scenarioId) {
    validateId(scenarioId, 'scenario');
    const applicable = new Set((await this.#listRuns()).filter(run =>
      run.scenarioId === scenarioId && (run.status === 'completed' || run.status === 'partial'))
      .map(run => run.captureMode));
    return captureModes.filter(mode => applicable.has(mode));
  }

  #memoryPath(id) {
    if (!memoryArtifactId.test(id)) throw evidenceError('INVALID_ARGUMENT', 'Invalid memory artifact reference');
    return join(this.#root, 'memory', id);
  }

  async #maintainMemory() {
    for (const entry of await this.#entries(join(this.#root, 'memory'))) {
      if (!entry.isDirectory() || !memoryArtifactId.test(entry.name)) continue;
      const directory = this.#memoryPath(entry.name);
      const manifest = join(directory, 'manifest.json');
      const record = await this.#readJson(manifest).catch(() => undefined);
      const expired = record?.status !== 'recording' && Date.parse(record?.finishedAt) < Date.now() - this.#retentionMs;
      const committed = new Set(Array.isArray(record?.stages) ? record.stages.map(stage => stage.fileName) : []);
      const files = await this.#entries(directory);
      if (!files.every(file => file.isFile() && /^(manifest\.json|\.stage-S[012]|S[012]\.(?:heapsnapshot|json)|\.tmp-[a-f0-9-]{36})$/.test(file.name))) continue;
      for (const file of files) {
        if (expired || (!record || record.status === 'recording') && file.name !== 'manifest.json' && !committed.has(file.name)) {
          const path = join(directory, file.name);
          await this.#guard(path);
          await unlink(path);
        }
      }
      if (expired || !record && !(await this.#entries(directory)).length) await rmdir(directory);
      else if (record?.status === 'recording') {
        await this.#writeJson(manifest, { ...record, status: 'interrupted', finishedAt: new Date().toISOString() },
          { replace: true, ignoreQuota: true });
      }
    }
  }

  beginMemoryCapture({ mode, scenarioHash, environment, plan }) {
    return this.#mutate(async () => {
      await this.#maintainMemory();
      const count = mode === 'three-snapshots' ? 3 : 1;
      const ceiling = mode === 'sampling' ? memorySampleLimit : memorySnapshotLimit;
      const disk = await statfs(this.#root, { bigint: true });
      const bytes = Math.min(ceiling, Math.floor((Math.min(this.#quotaBytes - await this.#size(this.#root),
        Number(disk.bsize * disk.bavail)) - 8 * MiB) / count));
      if (bytes < MiB) throw evidenceError('LIMIT_EXCEEDED', 'Insufficient memory artifact quota');
      const id = `artifact-${randomBytes(32).toString('hex')}`;
      const directory = this.#memoryPath(id);
      await this.#makeDirectory(directory);
      const manifest = join(directory, 'manifest.json');
      const record = { schemaVersion: 1, version: memoryVersion, id, mode, scenarioHash, environment,
        status: 'recording', startedAt: new Date().toISOString(), stages: [],
        ...(plan && { plan, snapshotByteLimit: bytes }) };
      await this.#writeJson(manifest, record);
      const paths = Object.fromEntries(memoryStages.map(stage => [stage, join(directory, `.stage-${stage}`)]));
      return { id, committedStages: () => [...record.stages], paths: { ...paths, sampleBytes: bytes, snapshotBytes: bytes,
        lifecycle: lifecycle => this.#mutate(async () => {
          if (!plan || record.status !== 'recording') throw artifactError('Invalid memory lifecycle checkpoint');
          await this.#writeJson(manifest, { ...record, lifecycle }, { replace: true });
          record.lifecycle = lifecycle;
        }),
        checkpoint: stage => this.#mutate(async () => {
          if (!memoryStages.includes(stage.stage) || record.status !== 'recording' ||
            record.stages.some(item => item.stage === stage.stage)) throw artifactError('Invalid memory checkpoint');
          if (stage.bytes > bytes) throw evidenceError('LIMIT_EXCEEDED', 'Memory stage exceeds its raw byte reservation');
          const path = paths[stage.stage];
          const digest = await this.#digest(path, bytes);
          if (stage.sha256 !== digest.sha256 || stage.bytes !== digest.bytes) throw artifactError('Memory checkpoint digest mismatch');
          const fileName = `${stage.stage}.${mode === 'sampling' ? 'json' : 'heapsnapshot'}`;
          const completedPath = join(directory, fileName);
          const completed = { ...stage, artifactId: `artifact-${semanticHash([id, stage.stage, digest.sha256])}`, fileName };
          await rename(path, completedPath);
          try {
            await this.#writeJson(manifest, { ...record, stages: [...record.stages, completed] }, { replace: true });
          } catch (error) {
            await rename(completedPath, path).catch(() => {});
            throw error;
          }
          record.stages.push(completed);
          return completed;
        }),
      }, finish: (status, errorCode, notes, { summary, allocationFailure, lifecycle } = {}) => this.#mutate(async () => {
        if (record.status !== 'recording') throw artifactError('Memory artifact already finalized');
        for (const path of Object.values(paths)) if (await this.#guard(path, { optional: true })) await unlink(path);
        const stages = summary && mode === 'sampling' ? record.stages.map(stage => ({ ...stage, summary })) : record.stages;
        const finalized = { ...record, status, errorCode, notes, allocationFailure, lifecycle: lifecycle ?? record.lifecycle, stages, finishedAt: new Date().toISOString() };
        await this.#writeJson(manifest, finalized, { replace: true, ignoreQuota: true });
        Object.assign(record, finalized);
        return record;
      }) };
    });
  }

  async getMemoryArtifact(id) {
    const directory = this.#memoryPath(id);
    const record = await this.#readJson(join(directory, 'manifest.json')).catch(error => {
      if (error.code === 'ENOENT') throw evidenceError('ARTIFACT_NOT_FOUND', 'Memory artifact was not found');
      throw error;
    });
    if (record.id !== id || record.schemaVersion !== 1 || record.version !== memoryVersion ||
      !['snapshot', 'sampling', 'three-snapshots'].includes(record.mode) || !['complete', 'partial', 'interrupted'].includes(record.status) ||
      !Array.isArray(record.stages) || record.stages.length > 3 || record.stages.some(stage => !stage ||
        !memoryStages.includes(stage.stage) || !['heap-snapshot', 'allocation-profile'].includes(stage.kind) ||
        !memoryArtifactId.test(stage.artifactId))) throw artifactError('Invalid or unfinished memory artifact');
    return record;
  }

  async getAllocationProfile({ artifactId, stage }) {
    const record = await this.getMemoryArtifact(artifactId);
    const found = record.stages.find(item => item.stage === stage && item.kind === 'allocation-profile');
    if (!found || record.mode !== 'sampling' || stage !== 'S0') throw evidenceError('ARTIFACT_NOT_FOUND');
    const sampling = allocationMetadataSchema.safeParse(found.sampling ?? found.summary);
    if (!sampling.success || !digestPattern.test(found.sha256) ||
      found.artifactId !== `artifact-${semanticHash([artifactId, stage, found.sha256])}` ||
      ![found.scope?.targetId, found.scope?.documentId, found.scope?.isolateId]
        .every(value => typeof value === 'string' && value.length > 0 && value.length <= 128)) {
      throw artifactError('Invalid allocation profile provenance');
    }
    const profile = await this.#readJson(join(this.#memoryPath(artifactId), 'S0.json'), memorySampleLimit, found.sha256);
    return { stage: found, profile, sampling: sampling.data };
  }

  async getMemorySnapshot({ artifactId, stage }) {
    const record = await this.getMemoryArtifact(artifactId);
    const found = record.stages.find(item => item.stage === stage && item.kind === 'heap-snapshot');
    if (!found || !memoryStages.includes(stage)) throw evidenceError('ARTIFACT_NOT_FOUND', 'Heap snapshot stage was not found');
    if (!memoryArtifactId.test(found.artifactId) || !digestPattern.test(found.sha256) ||
      !/^[a-f0-9-]{36}$/.test(found.namespace) || ![found.scope?.targetId, found.scope?.documentId, found.scope?.isolateId]
        .every(value => typeof value === 'string' && value.length > 0 && value.length <= 128)) throw artifactError('Invalid heap snapshot provenance');
    const path = join(this.#memoryPath(artifactId), `${stage}.heapsnapshot`);
    const digest = await this.#digest(path, memorySnapshotLimit);
    if (found.sha256 !== digest.sha256 || found.bytes !== digest.bytes) throw artifactError('Heap snapshot checksum changed');
    return { stage: found, path };
  }

  beginRun({ sessionId, scenarioId, scenarioHash, environment = {}, revision, captureMode, experiment, buildPin }) {
    return this.#mutate(async () => {
      await this.#retain();
      await this.#checkQuota(4096);
      const buildBinding = buildPin ? buildBindingSchema.parse({ pin: buildPin }) : undefined;
      if (buildBinding && revision !== buildBinding.pin.descriptor.revision) throw evidenceError('BUILD_IDENTITY_MISMATCH');
      const runId = `run-${randomUUID()}`;
      const membership = experiment ? await this.#reserveCriteriaAttempt(
        runId, { scenarioId, scenarioHash, revision, captureMode, buildPin: buildBinding?.pin }, experiment,
      ) : undefined;
      const path = this.#runPath(runId);
      await this.#makeDirectory(path);
      const recording = {
        schemaVersion: buildBinding ? 2 : 1, runId, sessionId, scenarioId, scenarioHash, revision, captureMode, environment,
        ...(membership ? { experiment: membership } : {}),
        ...(buildBinding ? { buildBinding } : {}),
        status: 'recording', createdAt: new Date().toISOString(), artifacts: [], assertions: [], steps: [],
      };
      if (buildBinding) recording.manifestHash = semanticHash(recording);
      await this.#writeJson(join(path, 'manifest.json'), recording);
      return { runId, tracePath: join(path, 'trace.json.gz'), ...(isDirectTrace(captureMode) && {
        traceQuotaBytes: this.#quotaBytes - await this.#size(this.#root) - 8 * MiB,
      }) };
    });
  }

  finalizeRun(runId, { status, assertions = [], steps = [], evidence, reason, durationMs, environment, traceCapture, traceImport, cpuProfile,
    limitations = [], buildObservation = {} } = {}) {
    return this.#mutate(async () => {
      if (!runStates.has(status)) throw evidenceError('INVALID_ARGUMENT', 'Invalid final run state');
      const path = this.#runPath(runId);
      const manifestPath = join(path, 'manifest.json');
      const record = await this.#readJson(manifestPath);
      if (record.status !== 'recording' || record.runId !== runId) throw evidenceError('CONFLICT', 'Run already finalized');
      validateBuildCommitment(record);
      const buildBinding = record.buildBinding ? buildBindingSchema.parse({
        pin: record.buildBinding.pin, start: buildObservation.start, end: buildObservation.end, mismatch: buildObservation.mismatch,
      }) : undefined;
      if (buildBinding && buildTrust(buildBinding) !== 'verified' && status === 'completed') status = 'partial';
      const tracePath = join(path, 'trace.json.gz');
      const artifacts = [];
      if (await this.#guard(tracePath, { optional: true })) {
        try {
          const digest = await this.#digest(tracePath, traceLimit, true);
          if (traceCapture?.artifact && (digest.sha256 !== traceCapture.artifact.sha256 || digest.bytes !== traceCapture.artifact.bytes)) {
            throw artifactError('Trace digest changed after staging validation');
          }
          await this.#checkQuota(4096);
          artifacts.push({
            ...digest, id: `artifact-${semanticHash([runId, 'trace'])}`, kind: 'trace',
            file: 'trace.json.gz', private: true,
          });
        } catch (error) {
          if (!['UNSAFE_ARTIFACT', 'LIMIT_EXCEEDED'].includes(error.code)) throw error;
          await this.#guard(tracePath);
          await unlink(tracePath);
          if (status === 'completed') status = 'partial';
          limitations = [...limitations, 'Raw trace failed format, size or quota validation'];
          if (traceCapture) {
            const { artifact: _rejected, ...diagnostics } = traceCapture;
            traceCapture = { ...diagnostics, status: 'partial', failedPhase: 'commit', errorCode: error.code,
              reason: error.code === 'LIMIT_EXCEEDED' ? 'disk-quota' : 'invalid-artifact' };
          }
          if (evidence) {
            const traceSource = id => ['chrome-trace', 'perfetto-layout', 'perfetto-cpu', 'raw-gc-trace'].includes(id);
            evidence.observations = evidence.observations.filter(item => !traceSource(item.sourceId));
            evidence.coverage = evidence.coverage.map(item => traceSource(item.sourceId) ? {
              sourceId: item.sourceId, adapterVersion: item.adapterVersion, scope: {}, status: 'unavailable',
              observedCount: 0, reasons: ['Private trace was not committed'],
            } : item);
          }
        }
      }
      if (cpuProfile) {
        try {
          const saved = await this.#writeJson(join(path, cpuProfileFile), cpuProfile, { limit: cpuProfileByteLimit });
          artifacts.push({ ...saved, id: cpuArtifactId(runId), kind: 'cpu-profile', file: cpuProfileFile, private: true });
        } catch (error) {
          if (!['UNSAFE_ARTIFACT', 'LIMIT_EXCEEDED', 'INVALID_ARGUMENT'].includes(error.code)) throw error;
          if (status === 'completed') status = 'partial';
          limitations = [...limitations, 'Raw CPU profile exceeded its artifact budget or failed validation'];
          if (evidence) {
            evidence.observations = evidence.observations.filter(item => item.sourceId !== cpuSource);
            evidence.coverage = evidence.coverage.map(item => item.sourceId !== cpuSource ? item : {
              ...item, status: 'unavailable', observedCount: 0, reasons: ['Private CPU profile was not committed'],
            });
          }
        }
      }
      if (evidence) {
        try {
          const normalized = normalizeEvidence({ ...evidence, runId });
          const knownArtifacts = new Set([normalized.artifactId, ...artifacts.map(artifact => artifact.id)]);
          if (normalized.observations.some(observation => observation.sourceRefs.some(ref => !knownArtifacts.has(ref.artifactId)))) {
            throw artifactError('Observation references an artifact outside this run');
          }
          const saved = await this.#writeJson(join(path, 'normalized.json'), normalized, { limit: evidenceLimit });
          artifacts.push({ ...saved, id: normalized.artifactId, kind: 'evidence', file: 'normalized.json', private: true });
        } catch (error) {
          if (!['UNSAFE_ARTIFACT', 'INVALID_ARGUMENT', 'LIMIT_EXCEEDED'].includes(error.code)) throw error;
          if (status === 'completed') status = 'partial';
          limitations = [...limitations, error.message];
        }
      }
      const run = {
        ...record, status, reason, limitations, assertions, steps, artifacts, durationMs,
        environment: environment ?? record.environment, completedAt: new Date().toISOString(),
        ...(traceCapture && { traceCapture }), ...(traceImport && { traceImport }),
      };
      if (buildBinding) {
        run.buildBinding = buildBinding;
        delete run.manifestHash;
        run.manifestHash = semanticHash(run);
      }
      await this.#writeJson(manifestPath, run, { replace: true, ignoreQuota: true });
      await this.#refreshIndex();
      return run;
    });
  }

  async getRun(runId) {
    try {
      const manifest = await this.#readJson(join(this.#runPath(runId), 'manifest.json'));
      if (manifest.status === 'recording') throw evidenceError('RUN_NOT_FOUND', 'Run is still recording');
      return validateManifest(manifest, runId);
    } catch (error) {
      if (error.code === 'ENOENT') throw evidenceError('RUN_NOT_FOUND', 'Run was not found');
      throw error;
    }
  }

  async getEvidence(runId) {
    const run = await this.getRun(runId);
    const artifact = run.artifacts.find(item => item.kind === 'evidence');
    if (!artifact) return normalizeEvidence({ runId });
    const stored = await this.#readJson(join(this.#runPath(runId), artifact.file), evidenceLimit, artifact.sha256);
    const evidence = validatePersistedEvidence(stored);
    if (evidence.artifactId !== artifact.id || evidence.runId !== runId) throw artifactError('Evidence belongs to another run');
    return evidence;
  }

  async tracePath(runId) {
    const run = await this.getRun(runId);
    const digest = run.artifacts.find(item => item.kind === 'trace');
    if (!digest) throw evidenceError('ARTIFACT_NOT_FOUND', 'No raw trace for this run');
    const path = join(this.#runPath(runId), digest.file);
    const actual = await this.#digest(path, traceLimit, true);
    if (actual.sha256 !== digest.sha256 || actual.bytes !== digest.bytes) throw artifactError('Trace hash mismatch');
    return path;
  }

  async getCpuProfile(run) {
    const digest = run.artifacts.find(item => item.kind === 'cpu-profile');
    if (!digest) throw evidenceError('ARTIFACT_NOT_FOUND', 'No raw CPU profile for this run');
    const profile = await this.#readJson(join(this.#runPath(run.runId), digest.file), cpuProfileByteLimit, digest.sha256);
    return { profile, artifactId: digest.id };
  }

  async cpuProfilePath(runId) {
    const run = await this.getRun(runId);
    const digest = run.artifacts.find(item => item.kind === 'cpu-profile');
    if (!digest) throw evidenceError('ARTIFACT_NOT_FOUND', 'No raw CPU profile for this run');
    const path = join(this.#runPath(runId), digest.file);
    const actual = await this.#digest(path, cpuProfileByteLimit);
    if (actual.sha256 !== digest.sha256 || actual.bytes !== digest.bytes) throw artifactError('CPU profile hash mismatch');
    return path;
  }

  saveReport(runId, report) {
    return this.#mutate(async () => {
      await this.getRun(runId);
      const evidence = await this.getEvidence(runId);
      validatePersistedReport(report);
      const knownIds = new Set(evidence.observations.map(item => item.id));
      if (report.runId !== runId || report.findings.some(finding => finding.evidence.some(ref =>
        ref.artifactId !== evidence.artifactId || !knownIds.has(ref.observationId)))) {
        throw artifactError('Report references could not be resolved');
      }
      const dir = join(this.#runPath(runId), 'reports');
      await this.#makeDirectory(dir);
      const reportId = `report-${semanticHash(report)}`;
      const path = join(dir, `${reportId}.json`);
      if (!await this.#guard(path, { optional: true })) await this.#writeJson(path, report);
      else await this.getReport(runId, reportId);
      await this.#refreshIndex();
      return { reportId };
    });
  }

  async getReport(runId, reportId) {
    await this.getRun(runId);
    const dir = join(this.#runPath(runId), 'reports');
    if (reportId === undefined) {
      const entries = (await this.#entries(dir))
        .filter(item => item.isFile() && /^report-[a-f0-9]{64}\.json$/.test(item.name));
      const sorted = await Promise.all(entries.map(async ({ name }) => ({
        name, modified: (await this.#guard(join(dir, name))).mtimeMs,
      })));
      sorted.sort((a, b) => b.modified - a.modified || a.name.localeCompare(b.name));
      reportId = sorted[0]?.name.slice(0, -5);
    }
    if (!reportId) throw evidenceError('ARTIFACT_NOT_FOUND', 'No report for this run');
    try {
      const report = validatePersistedReport(await this.#readJson(join(dir, `${validateId(reportId, 'report')}.json`)));
      if (report.runId !== runId || reportId !== `report-${semanticHash(report)}`) throw artifactError('Report hash mismatch');
      return report;
    } catch (error) {
      if (error.code === 'ENOENT') throw evidenceError('ARTIFACT_NOT_FOUND', 'Report was not found');
      throw error;
    }
  }

  async inspect(runId, refId, { sourceMapDir } = {}) {
    const run = await this.getRun(runId);
    const artifact = publicManifest(run).artifacts.find(item => item.id === refId);
    if (artifact) return { type: 'artifact', artifact };
    const evidence = await this.getEvidence(runId);
    const observation = evidence.observations.find(item => item.id === refId);
    if (observation) {
      const visible = publicObservation(observation, { functionNames: true });
      if (!sourceMapDir || !observation.data?.generatedPath) return { type: 'observation', observation: visible };
      const expectedMapSha256 = run.buildBinding?.pin.descriptor.sourceMapSha256;
      if (run.buildBinding && (buildTrust(run.buildBinding) !== 'verified' || !expectedMapSha256)) {
        return { type: 'observation', observation: visible, sourceMap: { status: 'unavailable', reason: 'BUILD_SCOPE_UNVERIFIED' } };
      }
      const { resolveOriginalLocation } = await import('../evidence/source-maps.mjs');
      return { type: 'observation', observation: visible, sourceMap: await resolveOriginalLocation(sourceMapDir, observation.data, { expectedMapSha256 }) };
    }
    if (typeof refId === 'string' && refId.startsWith('report-')) {
      return { type: 'report', report: await this.getReport(runId, refId) };
    }
    for (const entry of await this.#entries(join(this.#runPath(runId), 'reports'))) {
      if (!entry.isFile() || !/^report-[a-f0-9]{64}\.json$/.test(entry.name)) continue;
      const report = await this.getReport(runId, entry.name.slice(0, -5));
      const finding = report.findings.find(item => item.id === refId);
      if (finding) return { type: 'finding', finding };
    }
    throw evidenceError('ARTIFACT_NOT_FOUND', 'Reference was not found in this run');
  }

  #saveRecord(kind, directory, body) {
    return this.#mutate(async () => {
      const id = `${kind}-${semanticHash(body)}`;
      const path = join(this.#root, directory, `${id}.json`);
      if (!await this.#guard(path, { optional: true })) await this.#writeJson(path, body);
      else await this.#getRecord(kind, directory, id);
      return { [`${kind}Id`]: id };
    });
  }

  async #getRecord(kind, directory, id) {
    try {
      const body = await this.#readJson(join(this.#root, directory, `${validateId(id, kind)}.json`));
      if (id !== `${kind}-${semanticHash(body)}`) throw artifactError('Record hash mismatch');
      return body;
    } catch (error) {
      if (error.code === 'ENOENT') throw evidenceError('ARTIFACT_NOT_FOUND', 'Record was not found');
      throw error;
    }
  }

  async #researchJournal(researchId) {
    const path = join(this.#root, 'research', validateId(researchId, 'research'));
    const entries = (await this.#entries(path)).filter(entry => !/^\.tmp-[a-f0-9-]{36}$/.test(entry.name));
    if (entries.length > maxResearchEvents) throw artifactError('Research journal exceeds its event limit');
    entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    const events = [];
    const requestKeys = new Set();
    for (const [index, entry] of entries.entries()) {
      if (!entry.isFile() || entry.name !== journalFilename(index + 1)) throw artifactError('Research journal sequence is not contiguous');
      const body = await this.#readJson(join(path, entry.name), researchEventBytes);
      const event = checkJournalEvent(body, researchId, events.at(-1));
      if (event.requestKey && requestKeys.has(event.requestKey)) throw artifactError('Duplicate research journal request');
      if (event.requestKey) requestKeys.add(event.requestKey);
      events.push(event);
    }
    return { path, events };
  }

  async research(raw, context = {}) {
    const parsed = researchActionSchema.safeParse(raw);
    if (!parsed.success) throw evidenceError('INVALID_ARGUMENT', 'Invalid research journal operation');
    const action = parsed.data;
    if (action.operation === 'read') {
      const { events } = await this.#researchJournal(action.researchId);
      if (!events.length) throw evidenceError('ARTIFACT_NOT_FOUND', 'Research journal was not found');
      return journalResponse(events, action);
    }

    const request = action.requestId === undefined ? undefined : {
      key: semanticHash([action.operation, action.requestId]), hash: semanticHash({ ...action, requestId: undefined }),
    };
    const create = action.operation === 'create';
    const researchId = create ? `research-${semanticHash(request?.key ?? randomUUID())}` : action.researchId;
    const receipt = event => ({ operation: action.operation, researchId, revision: event.sequence, eventId: event.eventId });
    return this.#mutate(async () => {
      const { path, events } = await this.#researchJournal(researchId);
      const previous = events.at(-1);
      const retry = request && events.find(event => event.requestKey === request.key);
      if (retry) {
        if (retry.requestHash !== request.hash) throw evidenceError('CONFLICT', 'Research request ID has a different payload');
        return receipt(retry);
      }
      if (create && previous) throw evidenceError('CONFLICT', 'Research journal already exists');
      if (!create && !previous) throw evidenceError('ARTIFACT_NOT_FOUND', 'Research journal was not found');
      if (!create && previous.sequence !== action.expectedRevision) throw evidenceError('CONFLICT', 'Research journal revision changed');
      if (events.length === maxResearchEvents) throw evidenceError('LIMIT_EXCEEDED', 'Research journal is at its event limit');

      const data = await this.#researchEventData(action, events, context);
      const actor = ['resume', 'finish'].includes(action.operation) ? 'diagnostic-server' : 'mcp-client';
      const event = journalEvent(researchId, previous, data, actor, request);
      await this.#makeDirectory(path);
      await this.#writeJson(join(path, journalFilename(event.sequence)), event, { limit: researchEventBytes });
      return receipt(event);
    });
  }

  async #researchEventData(action, events, context) {
    const active = experimentState(events);
    const terminal = active && ['conclusion', 'inconclusive'].includes(active.state);
    if (action.operation === 'create') return { type: 'defined', goal: action.goal, symptom: action.symptom };
    if (action.operation === 'appendHypothesis') {
      for (const { runId, refId } of action.evidenceRefs) {
        if (runId === refId) await this.getRun(runId);
        else await this.inspect(runId, refId);
      }
      return { type: 'hypothesis', statement: action.statement, evidenceRefs: action.evidenceRefs };
    }
    if (action.operation === 'registerExperiment') {
      if (active && !terminal) throw evidenceError('PRECONDITION_FAILED', 'An unfinished experiment is already attached');
      if (events.some(event => event.data.type === 'experiment-registered' && event.data.criteriaId === action.criteriaId)) {
        throw evidenceError('CRITERIA_IMMUTABLE', 'Use a new criteria registration for a new experiment');
      }
      const registered = await this.getCriteria(action.criteriaId);
      return { type: 'experiment-registered', criteriaId: action.criteriaId, criteriaHash: registered.criteriaHash,
        experimentId: registered.experimentId, scenarioId: registered.contract.scenarioId,
        attemptsPerArm: registered.contract.samplePlan.attemptsPerArm, maxWallMs: action.maxWallMs };
    }

    if (!active || terminal) throw evidenceError('PRECONDITION_FAILED', 'An active criteria-bound experiment is required');
    const experiment = active.publicState;
    if (action.operation === 'resume') return this.#resumeResearch(active, context.session);
    if (['paused', 'executing'].includes(active.state)) throw evidenceError('PRECONDITION_FAILED', 'Reconcile the current checkpoint first');
    if (action.operation === 'finish') {
      const saved = await this.getVerification(action.verificationId);
      if (saved.criteriaId !== experiment.criteriaId || saved.criteriaHash !== experiment.criteriaHash || saved.experimentId !== experiment.experimentId) {
        throw evidenceError('PRECONDITION_FAILED', 'Verification is not from the registered experiment');
      }
      return { type: 'finished', verificationId: action.verificationId, verdict: saved.acceptanceStatus };
    }
    if (action.phase === 'paused') return { type: 'paused' };
    if (!experiment.remainingWallMs) throw evidenceError('PRECONDITION_FAILED', 'The journal wall time budget is exhausted');
    const ledger = await this.getCriteriaAttempts(experiment.criteriaId);
    const reservedIndex = ledger[action.arm].length + 1;
    if (reservedIndex > experiment.attemptsPerArm) throw evidenceError('PRECONDITION_FAILED', 'The registered arm is exhausted');
    if (action.sessionId) {
      const registered = await this.getCriteria(experiment.criteriaId);
      if (action.sessionId !== context.session?.id || context.session.revision !== registered.contract.arms[action.arm] ||
          (registered.contract.armBuildIds && context.session.buildPin?.buildId !== registered.contract.armBuildIds[action.arm])) {
        throw evidenceError('SESSION_NOT_FOUND', 'Open a current matching browser session before recording');
      }
    }
    return { type: 'attempt-started', attemptId: `attempt-${semanticHash([action.researchId, action.expectedRevision, experiment.criteriaId])}`,
      arm: action.arm, reservedIndex, sessionId: action.sessionId };
  }

  async #resumeResearch(active, session) {
    const { pending, criteriaId, criteriaHash, experimentId, remainingWallMs } = active.publicState;
    if (!pending && active.state !== 'paused') throw evidenceError('PRECONDITION_FAILED', 'Only a paused or pending checkpoint can be resumed');
    const data = { type: 'resumed', needsSession: !session || Boolean(pending?.sessionId && pending.sessionId !== session.id),
      budgetExhausted: remainingWallMs === 0 };
    if (!pending) return data;

    const ledger = await this.getCriteriaAttempts(criteriaId);
    const arm = ledger[pending.arm];
    if (arm.length > pending.reservedIndex) throw evidenceError('PRECONDITION_FAILED', 'More than one reservation followed the checkpoint');
    const runId = arm[pending.reservedIndex - 1];
    if (!runId) return { ...data, reconciled: { ...pending, outcome: 'reservation-unavailable' } };
    const path = join(this.#runPath(runId), 'manifest.json');
    let manifest;
    try { manifest = await this.#readJson(path); }
    catch (error) {
      if (error.code === 'ENOENT') return { ...data, reconciled: { ...pending, runId, outcome: 'reservation-unavailable' } };
      throw error;
    }
    if (manifest.status === 'recording') throw evidenceError('BUSY', 'The reserved attempt is still running');
    const run = validateManifest(manifest, runId);
    const membership = run.experiment;
    if (membership?.criteriaRef !== criteriaId || membership.criteriaHash !== criteriaHash || membership.experimentId !== experimentId ||
        membership.arm !== pending.arm || membership.attemptIndex !== pending.reservedIndex) {
      throw artifactError('Reserved attempt does not match the journal checkpoint');
    }
    return { ...data, reconciled: { ...pending, runId, outcome: run.status } };
  }

  campaign(researchId, action) {
    return this.#mutate(async () => {
      const { path, events } = await this.#researchJournal(researchId);
      const previous = events.at(-1);
      if (!previous) throw evidenceError('ARTIFACT_NOT_FOUND', 'Research journal was not found');
      if (action.expectedRevision !== undefined && action.expectedRevision !== previous.sequence) {
        throw evidenceError('CONFLICT', 'Research journal revision changed');
      }
      if (events.length === maxResearchEvents) throw evidenceError('LIMIT_EXCEEDED', 'Research journal is at its event limit');
      const experiment = experimentState(events);
      const state = campaignState(events);
      if (!experiment || (action.type !== 'finish' && ['conclusion', 'inconclusive'].includes(experiment.state))) {
        throw evidenceError('PRECONDITION_FAILED', 'An active criteria-bound experiment is required');
      }
      const data = await this.#campaignData(researchId, action, experiment, state);
      const event = journalEvent(researchId, previous, data, 'diagnostic-server');
      await this.#writeJson(join(path, journalFilename(event.sequence)), event, { limit: researchEventBytes });
      return { revision: event.sequence, data, state: campaignState([...events, event]) };
    });
  }

  async #campaignData(researchId, action, experiment, state) {
    const { criteriaId, attemptsPerArm, remainingWallMs } = experiment.publicState;
    if (action.type === 'plan') {
      if (state || experiment.publicState.pending) throw evidenceError('CONFLICT', 'A campaign or pending attempt already exists');
      const ledger = await this.getCriteriaAttempts(criteriaId);
      if (ledger.baseline.length || ledger.current.length) throw evidenceError('PRECONDITION_FAILED', 'A campaign must be planned before measurement');
      const registered = await this.getCriteria(criteriaId);
      const { scenario } = await this.getScenario(registered.contract.scenarioId);
      if (!scenario.steps.some(step => step.id === action.readinessStepId && step.action === 'waitFor')) {
        throw evidenceError('INVALID_ARGUMENT', 'Readiness must identify a declared scenario wait condition');
      }
      return { type: 'campaign-planned', campaignId: `campaign-${semanticHash([researchId, criteriaId, action.seed])}`,
        seed: action.seed, maxWorkUnits: action.maxWorkUnits, readinessStepId: action.readinessStepId,
        schedule: armSchedule(action.seed, attemptsPerArm), warmupRuns: scenario.measurement.warmupRuns };
    }
    if (!state) throw evidenceError('PRECONDITION_FAILED', 'Plan the campaign first');
    if (action.type === 'finish') {
      if (!state.pending || action.actionId !== state.pending.actionId || action.usedUnits > state.pending.reservedUnits) {
        throw evidenceError('CONFLICT', 'Campaign action no longer matches the pending checkpoint');
      }
      return { type: 'campaign-action-finished', actionId: action.actionId, usedUnits: action.usedUnits,
        outcome: action.outcome, reason: action.reason, runId: action.runId, diagnostic: action.diagnostic };
    }
    if (state.pending || experiment.publicState.pending) throw evidenceError('PRECONDITION_FAILED', 'Resume the pending campaign action first');
    if (!state.nextArm || !remainingWallMs) throw evidenceError('PRECONDITION_FAILED', 'The campaign has no remaining scheduled work');
    if (action.kind === 'step' && (state.circuitOpen || state.needsRemediation)) throw evidenceError('CIRCUIT_OPEN');
    if (action.kind === 'step' && (state.ready.length !== 2 || state.nextArm !== action.arm ||
        state.readinessEnvironments[action.arm] !== action.environment)) {
      throw evidenceError('PRECONDITION_FAILED', 'Preflight both arms and attach the scheduled application revision');
    }
    if (action.kind === 'preflight' && (state.circuitOpen || state.needsRemediation)) {
      const retryingFailedRemediation = state.remediationId === action.remediationId && state.lastAction?.outcome !== 'passed';
      if (!action.remediationId || retryingFailedRemediation) throw evidenceError('CIRCUIT_OPEN');
    }
    if (action.kind === 'preflight' && state.readinessEnvironments[action.arm] === action.environment &&
        (!action.remediationId || action.remediationId === state.remediationId)) {
      throw evidenceError('CONFLICT', 'This arm already passed preflight for the same environment');
    }
    const reservedUnits = action.kind === 'preflight' ? 1 : 1 + state.warmupRuns;
    if (state.consumedUnits + reservedUnits > state.maxWorkUnits) throw evidenceError('LIMIT_EXCEEDED', 'Campaign attempt budget exhausted');
    return { type: 'campaign-action-started', actionId: `campaign-action-${semanticHash([researchId, action.expectedRevision])}`,
      kind: action.kind, arm: action.arm, environment: action.environment, remediationId: action.remediationId, reservedUnits,
      ...(action.kind === 'step' && { journalAttemptId: `attempt-${semanticHash([researchId, action.expectedRevision + 1, criteriaId])}` }) };
  }

  saveCriteria(value) { return this.#saveRecord('criteria', 'criteria', value); }

  async getCriteria(id) {
    const record = await this.#getRecord('criteria', 'criteria', id);
    if (record.schemaVersion !== 1 || record.criteriaHash !== semanticHash(record.contract) ||
        !Number.isFinite(Date.parse(record.registeredAt))) throw artifactError('Invalid registered criteria');
    return record;
  }

  #criteriaAttemptsPath(criteriaRef) {
    return join(this.#root, 'criteria-attempts', validateId(criteriaRef, 'criteria') + '.json');
  }

  async getCriteriaAttempts(criteriaRef) {
    const path = this.#criteriaAttemptsPath(criteriaRef);
    if (!await this.#guard(path, { optional: true })) return { baseline: [], current: [] };
    const ledger = await this.#readJson(path);
    if (!ledger || ledger.criteriaRef !== criteriaRef || !['baseline', 'current'].every(arm => Array.isArray(ledger[arm]) &&
        ledger[arm].length <= 20 && ledger[arm].every(id => typeof id === 'string' && runIdPattern.test(id)))) {
      throw artifactError('Invalid experiment attempt ledger');
    }
    const ids = [...ledger.baseline, ...ledger.current];
    if (new Set(ids).size !== ids.length) throw artifactError('Duplicate experiment attempt');
    return ledger;
  }

  async #reserveCriteriaAttempt(runId, capture, { criteriaRef, arm }) {
    const registered = await this.getCriteria(criteriaRef);
    assertAttemptContract(registered, capture, arm);
    const ledger = await this.getCriteriaAttempts(criteriaRef);
    if (ledger[arm].length >= registered.contract.samplePlan.attemptsPerArm) {
      throw evidenceError('PRECONDITION_FAILED', 'Registered attempt budget is exhausted');
    }
    ledger[arm].push(runId);
    await this.#writeJson(this.#criteriaAttemptsPath(criteriaRef), { ...ledger, criteriaRef }, { replace: true });
    return { criteriaRef, criteriaHash: registered.criteriaHash, experimentId: registered.experimentId, arm, attemptIndex: ledger[arm].length };
  }

  saveAttestation(value) { return this.#saveRecord('attestation', 'attestations', value); }
  getAttestation(id) { return this.#getRecord('attestation', 'attestations', id); }

  saveComparison(value) { return this.#saveRecord('comparison', 'comparisons', value); }
  getComparison(id) { return this.#getRecord('comparison', 'comparisons', id); }
  saveVerification(value) { return this.#saveRecord('verification', 'verifications', value); }
  getVerification(id) { return this.#getRecord('verification', 'verifications', id); }

  exportRuns(runIds, { includeRaw = false } = {}) {
    return this.#mutate(async () => {
      if (includeRaw && !this.#allowRaw) throw evidenceError('UNSUPPORTED_CAPABILITY', 'Raw export requires an explicit owner setting');
      if (!Array.isArray(runIds) || runIds.length < 1 || runIds.length > 20 || new Set(runIds).size !== runIds.length) {
        throw evidenceError('INVALID_ARGUMENT', 'Export requires one to twenty distinct runs');
      }
      const artifactId = `artifact-${semanticHash(['export', randomUUID()])}`;
      const directory = join(this.#root, 'exports', artifactId);
      const staged = join(this.#root, 'tmp', artifactId);
      await this.#makeDirectory(staged);
      const files = [];
      try {
        const records = [];
        for (const runId of runIds) {
          const run = await this.getRun(runId);
          const evidence = await this.getEvidence(runId);
          let report;
          try {
            report = await this.getReport(runId);
          } catch (error) {
            if (error.code !== 'ARTIFACT_NOT_FOUND') throw error;
          }
          const fileName = `${runId}.json`;
          const output = join(staged, fileName);
          const record = {
            manifest: publicManifest(run),
            evidence: { ...evidence, observations: evidence.observations.map(publicObservation) },
            report,
          };
          const metadata = await this.#writeJson(output, record, { limit: evidenceLimit + jsonLimit });
          files.push(output);
          records.push({ runId, file: fileName, ...metadata });
          if (includeRaw && run.artifacts.some(item => item.kind === 'trace')) {
            const trace = run.artifacts.find(item => item.kind === 'trace');
            await this.#checkQuota(trace.bytes);
            const copy = join(staged, `${runId}.json.gz`);
            await copyFile(await this.tracePath(runId), copy, constants.COPYFILE_EXCL);
            files.push(copy);
            if ((await this.#digest(copy, traceLimit, true)).sha256 !== trace.sha256) throw artifactError('Raw export hash mismatch');
          }
          if (includeRaw) {
            const profile = run.artifacts.find(item => item.kind === 'cpu-profile');
            if (profile) {
              await this.#checkQuota(profile.bytes);
              const copy = join(staged, runId + '.cpuprofile');
              await copyFile(await this.cpuProfilePath(runId), copy, constants.COPYFILE_EXCL);
              files.push(copy);
              if ((await this.#digest(copy, cpuProfileByteLimit)).sha256 !== profile.sha256) throw artifactError('Raw CPU profile export hash mismatch');
            }
          }
        }
        const indexPath = join(staged, 'bundle.json');
        await this.#writeJson(indexPath, { schemaVersion: 1, artifactId, includeRaw, records });
        files.push(indexPath);
        await this.#guard(staged, { directory: true });
        await this.#guard(directory, { directory: true, optional: true });
        await rename(staged, directory);
        return { artifactId, includeRaw, runCount: records.length };
      } catch (error) {
        for (const file of files) await unlink(file);
        await rmdir(staged);
        throw error;
      }
    });
  }

  async close() {
    this.#closing = true;
    await this.#writes;
    if (!this.#lock) return;
    const path = join(this.#root, 'writer.lock');
    try {
      if ((await this.#readJson(path, 1024)).token === this.#lock.token) await unlink(path);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    this.#lock = undefined;
  }
}
