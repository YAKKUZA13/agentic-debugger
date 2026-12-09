import { validatedAttestation } from './parity-attestation.mjs';
import { queryAllocationSymbols, queryCpuSymbols, symbolVersion } from './analysis/profile-symbols.mjs';
import { phaseQuery, queryPhases } from './phase-metrics.mjs';
import { assertSessionBuild, identifyBuild } from './evidence/build-identity.mjs';
import { randomUUID } from 'node:crypto';
import { arch, cpus, platform, release, totalmem } from 'node:os';
import { ArtifactStore, publicManifest } from './storage/store.mjs';
import { analyze, compare, queryEvidence, verify } from './analysis/index.mjs';
import {
  assertRegisteredAttempt, criteriaComparisonOptions, decideRegistered, registerCriteria, validateRegisteredSeries, verificationMarkdown,
} from './analysis/criteria.mjs';
import { planCapture } from './analysis/planner.mjs';
import { queryEvidenceGraph } from './analysis/evidence-graph.mjs';
import { queryStaticHotPaths, staticHotPathsQuery } from './analysis/static-correlation.mjs';
import { metricCatalog } from './analysis/metric-registry.mjs';
import { assessRunMetrics } from './analysis/comparison.mjs';
import { semanticHash } from './evidence/index.mjs';
import { graphicsWorkerCapabilities } from './graphics-worker.mjs';
import { pageCapabilities } from './page-diagnostics.mjs';
import { browserCapabilities, connectBrowser } from './browser.mjs';
import { cpuCaptureProfile, cpuSampleIntervalUs, cpuVersion } from './cpu-profile.mjs';
import { analyzeTrace, perfettoCapabilities } from './perfetto.mjs';
import { DebuggerError, errorEnvelope } from './errors.mjs';
import { AuditLog } from './audit.mjs';
import { JobManager } from './jobs.mjs';
import { validateScenarioTargets, validateTarget } from './scenario.mjs';
import { baselineProfile, baselineProfileVersion, capturesTrace, directTraceProfile, directTraceVersion, isDirectTrace, traceProfiles, tracePolicyFingerprint } from './trace-capture.mjs';
import { executeCampaign } from './campaign-service.mjs';
import { allocationFailure, normalizeAllocation, validateAllocation } from './allocation-profile.mjs';
import { allocationLimits, allocationVersion, isMemoryCapture, memoryVersion } from './memory-contract.mjs';
import { analysisEligibility, heapCapabilities, inspectHeap, publicMemory } from './heap-analyzer.mjs';

import { version } from './version.mjs';
const traceSource = 'perfetto';
const readOnlyToolNames = new Set(['debug_capabilities', 'debug_status', 'debug_inspect', 'debug_query', 'debug_diagnose', 'debug_plan']);
export const limits = Object.freeze({ inputBytes: 256 * 1024, outputBytes: 32 * 1024, activeJobs: 1, activeSessions: 1, captureMs: 60_000, repetitions: 20 });
export const guide = 'Connect to an authorized local application → record a declarative test scenario → poll status → diagnose the run → inspect evidence → change the application outside this server → replay the same scenario → compare and verify. Observed findings describe measurements. Candidate findings require controlled confirmation. Partial and inconclusive results identify missing coverage. Raw traces remain local by default.';

function safeTarget(url) {
  return new URL(url).origin;
}

export class DiagnosticService {
  static async open(config) {
    const store = await ArtifactStore.open(config.storeDir, { readOnly: config.readOnly, allowRaw: config.allowRaw });
    try {
      const audit = await AuditLog.open(config.storeDir, { readOnly: config.readOnly });
      const jobs = await JobManager.open(config.storeDir, { readOnly: config.readOnly, audit });
      return new DiagnosticService(config, store, jobs, audit);
    }
    catch (error) { await store.close(); throw error; }
  }

  constructor(config, store, jobs, audit) {
    this.config = config;
    this.store = store;
    this.jobs = jobs;
    this.audit = audit;
    this.offlineReports = new Map();
    this.offlineReportBytes = 0;
    this.session = undefined;
    this.closeQueued = false;
    this.memoryReadActive = undefined;
    this.pageReadActive = false;
    this.closing = undefined;
  }

  async capabilities() {
    const browser = await browserCapabilities(this.config);
    const perfetto = await perfettoCapabilities(this.config);
    const captureUnavailableReason = this.config.readOnly ? 'The store is read-only.'
      : browser.chrome.status !== 'available' || browser.devtools.status !== 'available'
        ? 'Local capture requires Chrome and the pinned DevTools MCP dependency.' : undefined;
    const connection = this.session?.connection;
    const origin = connection && !connection.isClosed() ? connection.pageOrigin() : undefined;
    return {
      page: pageCapabilities(this.config, browser, origin ? { origin } : undefined),
      version, schemaVersion: 1, metricCatalog: metricCatalog(captureUnavailableReason),
      backends: { ...browser, perfetto, ...graphicsWorkerCapabilities(captureUnavailableReason), staticPerformance: {
        status: this.config.staticIndex ? 'experimental' : 'disabled',
        version: this.config.staticIndex?.analyzerVersion,
        provenance: 'Owner-provided index and verified CPU observations via debug_query static.hotPaths.',
      }, browserRaf: {
        status: captureUnavailableReason ? 'unavailable' : 'experimental',
        provenance: 'Opt in with scenario.measurement.frames for visible main-document rAF scheduling intervals.',
      }, cdpMemory: {
        status: captureUnavailableReason ? 'unavailable' : 'experimental',
        version: memoryVersion, sampling: { version: allocationVersion, scope: 'main-isolate',
          inclusion: ['live-only', 'minor-and-major'], availability: captureUnavailableReason ? 'unavailable' : 'runtime-preflight',
          exclusive: true, limits: allocationLimits, nativeResponse: 'whole-profile', offlineReplay: true },
        heap: heapCapabilities({ large: this.config.largeHeapAnalysis, capture: !captureUnavailableReason, ownerNames: this.config.heapOwnerNames?.length > 0 }), provenance: this.config.readOnly ? 'Offline heap and allocation artifacts.' : 'Use debug_memory for main renderer sampling, private snapshots and offline analysis.',
      }, profileSymbols: { version: symbolVersion, status: this.config.sourceMapDir && this.config.staticIndex ? 'available' : 'disabled',
        provenance: 'Opt in with symbolize=true on native CPU queries or allocation replay. Checked locations require a verified build and approved local index and source map directory.',
      }, ...(this.config.readOnly ? {} : {
        cdpCpu: {
          status: captureUnavailableReason ? 'unavailable' : 'experimental',
          version: cpuVersion, provenance: 'Use capture=cpu for one owned main renderer isolate. Worker and GPU profiling are unavailable in this mode.',
        },
        cdpTrace: {
          status: captureUnavailableReason ? 'unavailable' : 'experimental',
          version: directTraceVersion, profiles: traceProfiles, provenance: `Use capture=${directTraceProfile} explicitly. No upstream DevTools insights.`,
        },
        baseline: {
          status: captureUnavailableReason ? 'unavailable' : 'experimental',
          version: baselineProfileVersion, provenance: `Use capture=${baselineProfile} for browser observations without a trace.`,
        },
      }) },
      modes: captureUnavailableReason ? [] : ['standard', 'extended'],
      limits, offline: this.config.offline, readOnly: this.config.readOnly,
    };
  }

  getSession(id) {
    if (!this.session || this.session.id !== id) throw new DebuggerError('SESSION_NOT_FOUND');
    return this.session;
  }

  async connect(args, signal, phase) {
    if (this.session || this.closeQueued) throw new DebuggerError('BUSY');
    const origin = safeTarget(args.url);
    const buildPin = args.build ? identifyBuild(origin, args.build) : undefined;
    if (buildPin && (!this.config.buildIdentityOrigins?.includes(origin) ||
        (args.revision !== undefined && args.revision !== buildPin.descriptor.revision))) {
      throw new DebuggerError('BUILD_IDENTITY_MISMATCH');
    }
    phase('connect');
    const sessionId = `session-${randomUUID()}`;
    const connection = await connectBrowser(this.config, args.url, signal, this.audit, buildPin, sessionId);
    if (signal.aborted) {
      await connection.close();
      signal.throwIfAborted();
    }
    this.session = { id: sessionId, connection, revision: buildPin?.descriptor.revision ?? args.revision, buildPin };
    return { sessionId, targetOrigin: safeTarget(connection.url()), ...(buildPin && { buildId: buildPin.buildId }), status: 'complete' };
  }

  async closeSession(id, phase) {
    phase('cleanup');
    const session = this.getSession(id);
    try {
      await this.jobs.cancelSession(id);
      await session.connection.close();
      return { sessionId: id, status: 'complete' };
    } finally {
      if (this.session === session) this.session = undefined;
      this.closeQueued = false;
    }
  }

  async record(session, entry, mode, revision, signal, phase, experiment, onWarmup) {
    signal.throwIfAborted();
    validateScenarioTargets(entry.scenario, session.connection.url(), this.config.allowOrigins);
    assertSessionBuild(session, entry.scenario, revision);
    const buildObservation = {};
    const { browserVersion, backendVersion, backendSchemaHash, headless } = session.connection.metadata;
    const traceExpected = capturesTrace(mode);
    const environment = {
      nodeVersion: process.version,
      browserVersion, backendVersion, backendSchemaHash, headless,
      os: platform(), arch: arch(), platformRelease: release(),
      hardware: { cpu: cpus()[0]?.model, logicalCpus: cpus().length, memoryBytes: totalmem() },
      viewport: entry.scenario.viewport, reset: entry.scenario.reset, captureMode: mode,
      ...(isDirectTrace(mode) && { traceProfileVersion: traceProfiles[mode].version, tracePolicyFingerprint: tracePolicyFingerprint(mode) }),
      ...(mode === baselineProfile && { captureProfileVersion: baselineProfileVersion }),
      ...(mode === cpuCaptureProfile && { cpuVersion, cpuSampleIntervalUs }),
    };
    phase('prepare');
    const { runId, tracePath, traceQuotaBytes } = await this.store.beginRun({
      sessionId: session.id, scenarioId: entry.scenarioId, scenarioHash: entry.scenarioHash,
      revision, captureMode: mode, environment, experiment, buildPin: session.buildPin,
    });
    let captured;
    let imported;
    let captureError;
    let importError;
    const importDiagnostics = isDirectTrace(mode) ? { phaseMs: {}, backend: 'perfetto' } : undefined;
    try {
      signal.throwIfAborted();
      phase('capture');
      const capture = () => session.connection.capture(entry.scenario, { tracePath, traceQuotaBytes, signal, runId, mode, phase, onWarmup, buildObservation });
      if (isDirectTrace(mode)) {
        const span = this.audit.begin('upstream', 'trace.capture', { backend: 'cdp', args: { runId, capture: mode } });
        let code;
        try {
          captured = await this.audit.within(span, capture);
          if (!captured.trace) code = captured.traceCapture?.errorCode ?? 'CAPTURE_FAILED';
        } catch (error) { code = errorEnvelope(error).code; throw error; }
        finally {
          this.audit.finish(span, { code, outcome: code === 'CANCELLED' ? 'cancelled' : code ? 'failed' : 'ok' });
        }
      } else captured = await capture();
      if (captured.trace && !signal.aborted) {
        phase('import');
        try {
          imported = await this.audit.measureUpstream('perfetto', 'trace.query', undefined, () => analyzeTrace(this.config, {
            tracePath, runId, signal, clocks: captured.clocks,
            clockMarkers: captured.traceCapture?.windowEnd === 'duration-limit' ? [] : captured.clockMarkers,
            traceProfile: mode, expectedArtifact: captured.traceCapture?.artifact, diagnostics: importDiagnostics,
          }), { runId });
        } catch (error) { importError = errorEnvelope(error); }
        if (importDiagnostics) {
          importDiagnostics.status = imported ? 'complete' : 'unavailable';
          if (imported) Object.assign(importDiagnostics, imported.importSummary);
          else importDiagnostics.errorCode = importError?.code;
        }
      }
    } catch (error) {
      captureError = error;
      captured = error.captured;
      if (error.code === 'BUILD_IDENTITY_MISMATCH') buildObservation.mismatch = true;
    }

    phase('finalize');
    const reason = captureError ? errorEnvelope(captureError) : importError;
    const abort = signal.aborted ? errorEnvelope(signal.reason) : undefined;
    const scopedTraceUnavailable = isDirectTrace(mode) && mode !== directTraceProfile &&
      imported?.coverage.some(source => source.status === 'unavailable' || source.status === 'partial');
    const status = abort ? (abort.code === 'TIMEOUT' ? 'failed' : 'cancelled')
      : captureError || captured?.status === 'failed' ? 'failed'
      : captured?.status === 'partial' || (traceExpected && (!captured?.trace || !imported || scopedTraceUnavailable)) ? 'partial' : 'completed';
    const clocks = new Map((captured?.clocks ?? []).map(item => [item.clockId, item]));
    for (const item of imported?.clocks ?? []) clocks.set(item.clockId, item);
    const coverage = [...(captured?.coverage ?? []), ...(imported?.coverage ?? [])];
    if (!imported && captured) coverage.push({
      sourceId: traceSource, adapterVersion: '1',
      status: captured.traceCapture?.quarantine ? 'partial' : traceExpected ? 'unavailable' : 'not-applicable',
      scope: {}, observedCount: 0,
      reasons: [traceExpected
        ? importError?.message ?? `No usable trace was available for import${captured.traceCapture?.errorCode ? ` (${captured.traceCapture.reason ?? captured.traceCapture.errorCode})` : ''}`
        : 'The selected capture profile does not request a trace.'],
    });
    const final = await this.store.finalizeRun(runId, {
      status, buildObservation, reason: (abort ?? reason)?.code ?? captured?.traceCapture?.errorCode,
      environment: { ...environment, ...(imported?.version && { perfettoVersion: imported.version }) },
      cpuProfile: captured?.cpuProfile,
      traceCapture: captured?.traceCapture, traceImport: importDiagnostics?.status ? importDiagnostics : undefined,
      assertions: captured?.assertions, steps: captured?.steps, durationMs: captured?.durationMs,
      limitations: [...(captured?.limitations ?? []), ...(imported?.limitations ?? []), ...(reason ? [reason.message] : [])],
      evidence: captured ? { clocks: [...clocks.values()], coverage, observations: [...(captured.observations ?? []), ...(imported?.observations ?? [])] } : undefined,
    });
    if (buildObservation.mismatch || session.connection.isClosed?.() || reason?.code === 'BROWSER_DISCONNECTED') {
      await session.connection.close().catch(() => {});
      if (this.session === session) this.session = undefined;
    }
    if (captureError && !abort) {
      throw Object.assign(new DebuggerError(reason.code), { result: { runIds: [runId], status: 'partial' } });
    }
    return final;
  }

  async offlineReport(runId, focus = 'auto') {
    const manifest = await this.store.getRun(runId);
    const evidence = await this.store.getEvidence(runId);
    return { manifest, report: analyze(manifest, evidence, { focus }) };
  }

  rememberReport(report) {
    const reportId = `report-${semanticHash(report)}`;
    const size = Buffer.byteLength(JSON.stringify(report));
    const key = `${report.runId}:${reportId}`;
    const capacity = 8 * 1024 * 1024;
    if (size > capacity) throw new DebuggerError('LIMIT_EXCEEDED');
    const previous = this.offlineReports.get(key);
    if (previous) {
      this.offlineReports.delete(key);
      this.offlineReportBytes -= previous.size;
    }
    while (this.offlineReports.size >= 16 || this.offlineReportBytes + size > capacity) {
      const [id, oldest] = this.offlineReports.entries().next().value;
      this.offlineReports.delete(id);
      this.offlineReportBytes -= oldest.size;
    }
    this.offlineReports.set(key, { report, size });
    this.offlineReportBytes += size;
    return reportId;
  }

  /** @param {AbortSignal} [signal] */
  async invoke(name, args, signal) {
    const researchRead = name === 'debug_research' && args.operation === 'read';
    const memoryRead = name === 'debug_memory' && !isMemoryCapture(args.mode);
    if (this.config.readOnly && !readOnlyToolNames.has(name) && !researchRead && !memoryRead) throw new DebuggerError('UNSUPPORTED_CAPABILITY');
    if (this.memoryReadActive && ['debug_record', 'debug_replay', 'debug_campaign'].includes(name)) throw new DebuggerError('BUSY');
    if (this.pageReadActive && (['debug_record', 'debug_replay', 'debug_campaign', 'debug_app'].includes(name) ||
        name === 'debug_memory' && isMemoryCapture(args.mode))) throw new DebuggerError('BUSY');
    switch (name) {
      case 'debug_capabilities': return this.capabilities();
      case 'debug_plan': {
        if (args.sessionId) this.getSession(args.sessionId);
        const capabilities = await this.capabilities();
        const criteria = args.criteriaRef ? await this.store.getCriteria(args.criteriaRef) : undefined;
        let entry;
        if (args.runId) {
          const manifest = await this.store.getRun(args.runId);
          const evidence = manifest.artifacts.some(item => item.kind === 'evidence') ? await this.store.getEvidence(args.runId) : undefined;
          entry = { manifest, evidence };
        }
        return planCapture(args, {
          backends: capabilities.backends, criteria, entry, readOnly: this.config.readOnly,
          sessionId: args.sessionId ?? this.session?.id, busy: Boolean(this.jobs.active || this.jobs.cleanup || this.closeQueued || this.memoryReadActive),
        });
      }
      case 'debug_memory': {
        const capabilities = heapCapabilities({ large: this.config.largeHeapAnalysis });
        if (args.mode === 'read') return publicMemory(await this.store.getMemoryArtifact(args.artifactId), capabilities);
        if (memoryRead) {
          if (this.closing) throw new DebuggerError('CANCELLED');
          if (this.memoryReadActive || this.jobs.active || this.jobs.cleanup) throw new DebuggerError('BUSY');
          const controller = new AbortController();
          const query = args.mode === 'allocation-replay' ? (async () => {
            const replaySignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
            replaySignal.throwIfAborted();
            const { stage, profile, sampling } = await this.store.getAllocationProfile(args.profile);
            replaySignal.throwIfAborted();
            const validated = validateAllocation(profile);
            if (args.symbolize) {
              const symbols = await queryAllocationSymbols(validated, profile.symbolEvidence, sampling, args, {
                index: this.config.staticIndex, sourceMapDir: this.config.sourceMapDir, artifactId: stage.artifactId, signal: replaySignal,
              });
              return { type: 'allocation-replay', artifactId: args.profile.artifactId, stage: stage.stage,
                source: { artifactId: stage.artifactId, sha256: stage.sha256, scope: 'main-isolate' }, ...symbols };
            }
            const analysis = normalizeAllocation(validated, sampling, args.page, args.limit);
            return { type: 'allocation-replay', artifactId: args.profile.artifactId, stage: stage.stage,
              source: { artifactId: stage.artifactId, sha256: stage.sha256, scope: 'main-isolate' },
              ...analysis, page: args.page, limit: args.limit,
              ...((args.page + 1) * args.limit < analysis.siteCount && { nextPage: args.page + 1 }) };
          })() : inspectHeap(this.config.storeDir, this.store, args, this.audit, { large: this.config.largeHeapAnalysis,
            ownerNames: this.config.heapOwnerNames, signal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal });
          this.memoryReadActive = { controller, query };
          try { return await query; }
          finally { this.memoryReadActive = undefined; }
        }
        return this.jobs.submit(name, args, async (signal, phase) => {
          if (this.closeQueued || this.memoryReadActive) throw new DebuggerError('BUSY');
          const session = this.getSession(args.sessionId);
          phase('prepare');
          let memory;
          try {
            const plan = args.mode === 'three-snapshots' ? {
              prepare: args.prepare, readiness: args.readiness, load: args.load, repeats: args.repeats,
              cleanup: args.cleanup, postCleanup: args.postCleanup, gc: args.gc, target: args.target,
              jobTimeoutMs: 180000,
            } : undefined;
            memory = await this.store.beginMemoryCapture({ mode: args.mode,
              scenarioHash: semanticHash(plan ?? [args.scenario, args.load, args.cleanup]),
              environment: session.connection.metadata, plan });
            const paths = plan ? { ...memory.paths, checkpoint: stage => memory.paths.checkpoint({
              ...stage, analysisEligibility: analysisEligibility(stage, capabilities),
            }) } : memory.paths;
            const result = await session.connection.memory(args, { signal, phase, paths, artifactId: memory.id });
            const record = await memory.finish(result.status, undefined, result.notes, {
              summary: result.summary, lifecycle: result.lifecycle,
            });
            const { stages } = publicMemory(record, capabilities);
            return { artifactId: memory.id, status: 'complete',
              analysisEligibility: stages.filter(stage => stage.analysisEligibility).map(({ stage, analysisEligibility }) => ({ stage, analysisEligibility })) };
          } catch (error) {
            if (!memory && args.mode !== 'sampling') throw error;
            let allocation = args.mode === 'sampling' ? error.allocationFailure ?? allocationFailure(error, args,
              memory ? 'checkpoint' : 'preflight', memory ? 'manifest-store-failed' : 'artifact-reservation-failed',
              memory?.committedStages().map(stage => stage.artifactId)) : undefined;
            const code = allocation?.code ?? errorEnvelope(error).code;
            let stages = [];
            if (memory) {
              try {
                const record = await memory.finish('partial', code, error.notes, { allocationFailure: allocation, lifecycle: error.lifecycle });
                stages = publicMemory(record, capabilities).stages;
              } catch (storeError) {
                if (!allocation) throw storeError;
                // The raw checkpoint may exist, but a recording manifest cannot be opened for replay.
                allocation = error.allocationFailure
                  ? { ...allocation, artifactRefs: [], retry: 'explicit-new-capture' }
                  : allocationFailure(storeError, args, 'checkpoint', 'manifest-store-failed');
                memory = undefined;
              }
            }
            throw Object.assign(new DebuggerError(allocation?.code ?? code), { result: { status: 'partial',
              ...(memory && { artifactId: memory.id }),
              ...(allocation && { allocationFailure: allocation }),
              ...(error.captureBoundary && { captureBoundary: error.captureBoundary }),
              analysisEligibility: stages.filter(stage => stage.analysisEligibility).map(({ stage, analysisEligibility }) => ({ stage, analysisEligibility })),
            } });
          } finally {
            if (session.connection.isClosed?.() && this.session === session) this.session = undefined;
          }
        }, { timeoutMs: 180000 });
      }
      case 'debug_research': {
        if (this.activeCampaign && args.researchId === this.activeCampaign && args.operation !== 'read') throw new DebuggerError('BUSY');
        if (this.jobs.active && ['registerExperiment', 'checkpoint', 'resume', 'finish'].includes(args.operation)) throw new DebuggerError('BUSY');
        const session = this.session?.connection.isClosed?.() ? undefined : this.session;
        return this.store.research(args, { session });
      }
      case 'debug_campaign': return this.jobs.submit(name, args, async (signal, phase) => {
        this.activeCampaign = args.researchId;
        try { return await executeCampaign(this, args, signal, phase); }
        finally { this.activeCampaign = undefined; }
      }, { timeoutMs: 180000 });
      case 'debug_status': return this.jobs.status(args.jobId);
      case 'debug_cancel': return this.jobs.cancel(args.jobId);
      case 'debug_page': {
        if (args.view === 'screenshot' && !this.config.screenshotOrigins?.length) throw new DebuggerError('UNSUPPORTED_CAPABILITY');
        if (this.jobs.active || this.closeQueued || this.pageReadActive) throw new DebuggerError('BUSY');
        const session = this.getSession(args.sessionId);
        this.pageReadActive = true;
        try { return await session.connection.page(args.view, signal); }
        finally { this.pageReadActive = false; }
      }
      case 'debug_inspect': {
        if (args.metricId && !args.refId.startsWith('comparison-')) throw new DebuggerError('INVALID_ARGUMENT');
        if (args.refId === args.runId) return { type: 'manifest', manifest: publicManifest(await this.store.getRun(args.runId)) };
        const report = this.offlineReports.get(`${args.runId}:${args.refId}`)?.report;
        if (report) return { type: 'report', report };
        if (args.refId.startsWith('comparison-')) {
          const comparison = await this.store.getComparison(args.refId);
          if (![...comparison.baselineRunIds, ...comparison.currentRunIds].includes(args.runId)) throw new DebuggerError('ARTIFACT_NOT_FOUND');
          const { baselineRevisions: _baseline, currentRevisions: _current, ...publicComparison } = comparison;
          if (!args.metricId) return { type: 'comparison', comparison: publicComparison };
          const metric = Object.hasOwn(comparison.metrics, args.metricId) ? comparison.metrics[args.metricId] : undefined;
          if (!metric) throw new DebuggerError('ARTIFACT_NOT_FOUND');
          const { attempts, ...stats } = metric[args.arm];
          return { type: 'comparison', comparison: {
            schemaVersion: comparison.schemaVersion, comparisonId: args.refId, metricId: args.metricId,
            arm: args.arm, status: metric.status, reason: metric.reason, excluded: metric.excluded, stats, attempts,
          } };
        }
        if (args.refId.startsWith('verification-')) {
          const verification = await this.store.getVerification(args.refId);
          if (!verification.runIds.includes(args.runId)) throw new DebuggerError('ARTIFACT_NOT_FOUND');
          const { intervention, ...body } = verification;
          return { type: 'verification', verification: {
            ...body, ...(intervention && { intervention: { revisionsMatch: intervention.revisionsMatch } }),
            ...(body.schemaVersion === 2 && args.detail === 'evidence' ? { markdown: verificationMarkdown(body) } : {}),
          } };
        }
        return this.store.inspect(args.runId, args.refId, { sourceMapDir: this.config.sourceMapDir });
      }
      case 'debug_query': {
        const evidence = await this.store.getEvidence(args.runId);
        const page = { limit: args.limit, cursor: args.cursor };
        if ((args.parameters.symbolize || args.parameters.symbolView) && args.queryId !== staticHotPathsQuery) {
          if (!args.parameters.symbolize || !['cpu.topFunctions', 'cpu.callStacks'].includes(args.queryId)) {
            throw new DebuggerError('INVALID_ARGUMENT');
          }
          const manifest = await this.store.getRun(args.runId);
          return queryCpuSymbols({ manifest, evidence, queryId: args.queryId, parameters: args.parameters, page,
            load: () => this.store.getCpuProfile(manifest),
            options: { index: this.config.staticIndex, sourceMapDir: this.config.sourceMapDir, signal },
          });
        }
        if (args.queryId === phaseQuery) return queryPhases(evidence, args.parameters, page);
        if (args.queryId === 'evidence.graph') {
          return queryEvidenceGraph(await this.store.getRun(args.runId), evidence, args.parameters, page);
        }
        if (args.queryId === staticHotPathsQuery) {
          return queryStaticHotPaths(await this.store.getRun(args.runId), evidence, this.config.staticIndex, {
            ...page, parameters: args.parameters, sourceMapDir: this.config.sourceMapDir,
            verifyProfile: () => this.store.cpuProfilePath(args.runId),
          });
        }
        return queryEvidence(evidence, args.queryId, args.parameters, page);
      }
      case 'debug_connect': {
        validateTarget(args.url, this.config.allowOrigins);
        return this.jobs.submit(name, args, (signal, phase) => this.connect(args, signal, phase));
      }
      case 'debug_close': return this.jobs.submit(name, args, async (_signal, phase) => {
        if (this.closeQueued) throw new DebuggerError('BUSY');
        this.closeQueued = true;
        try { return await this.closeSession(args.sessionId, phase); }
        finally { this.closeQueued = false; }
      }, { allowDuringWork: true });
      case 'debug_record': return this.jobs.submit(name, args, async (signal, phase) => {
        if (this.closeQueued) throw new DebuggerError('BUSY');
        const session = this.getSession(args.sessionId);
        validateScenarioTargets(args.scenario, session.connection.url(), this.config.allowOrigins);
        const entry = await this.store.saveScenario(args.scenario);
        const experiment = args.criteriaRef ? { criteriaRef: args.criteriaRef, arm: args.arm } : undefined;
        const manifest = await this.record(session, entry, args.capture, session.revision, signal, phase, experiment);
        return { runIds: [manifest.runId], scenarioId: entry.scenarioId,
          artifactIds: manifest.artifacts.map(item => item.id), status: manifest.status === 'completed' ? 'complete' : 'partial' };
      });
      case 'debug_replay': return this.jobs.submit(name, args, async (signal, phase) => {
        if (this.closeQueued) throw new DebuggerError('BUSY');
        const session = this.getSession(args.sessionId);
        const entry = await this.store.getScenario(args.scenarioId);
        const registered = args.criteriaRef ? await this.store.getCriteria(args.criteriaRef) : undefined;
        const knownModes = registered ? [registered.contract.captureProfile] : await this.store.scenarioCaptureModes(entry.scenarioId);
        if (args.capture === undefined && knownModes.length > 1) throw new DebuggerError('CONFLICT');
        if (registered && args.revision !== undefined && args.revision !== session.revision) throw new DebuggerError('PRECONDITION_FAILED');
        const captureMode = args.capture ?? knownModes[0] ?? 'standard';
        const experiment = registered ? { criteriaRef: args.criteriaRef, arm: args.arm } : undefined;
        const runIds = [];
        let complete = true;
        for (let index = 0; index < args.repetitions && !signal.aborted; index++) {
          try {
            const run = await this.record(session, entry, captureMode, args.revision ?? session.revision, signal, phase, experiment);
            runIds.push(run.runId);
            complete &&= run.status === 'completed';
          } catch (error) {
            throw Object.assign(error, { result: { runIds: [...runIds, ...(error.result?.runIds ?? [])], scenarioId: entry.scenarioId, status: 'partial' } });
          }
        }
        return { runIds, scenarioId: entry.scenarioId, status: complete && !signal.aborted ? 'complete' : 'partial' };
      }, { timeoutMs: 120_000 + 35_000 * (args.repetitions - 1) });
      case 'debug_diagnose': return this.jobs.submit(name, args, async (signal, phase) => {
        phase('analyze');
        const { report } = await this.offlineReport(args.runId, args.focus);
        signal.throwIfAborted();
        if (this.config.readOnly) {
          const reportId = this.rememberReport(report);
          return { runIds: [args.runId], reportId,
            summary: `${report.findings.length} findings. Report available for this read-only session.`,
            status: report.status === 'complete' ? 'complete' : 'partial' };
        }
        const { reportId } = await this.store.saveReport(args.runId, report);
        return { reportId, runIds: [args.runId], status: report.status === 'complete' ? 'complete' : 'partial', summary: `${report.findings.length} findings` };
      });
      case 'debug_criteria': return this.jobs.submit(name, args, async (signal, phase) => {
        phase('prepare');
        validateTarget(args.plan.scenario.startUrl, this.config.allowOrigins);
        validateScenarioTargets(args.plan.scenario, args.plan.scenario.startUrl, this.config.allowOrigins);
        signal.throwIfAborted();
        for (const assertion of args.plan.scenario.assertions) {
          if (assertion.kind !== 'appMeasurement') continue;
          validateTarget(assertion.origin, this.config.allowOrigins);
          if (!this.config.webmcp || !this.config.appDiagnosticApprovals?.some(item =>
            item.origin === assertion.origin && item.backend === assertion.backend && item.name === assertion.name)) {
            throw new DebuggerError('UNSUPPORTED_CAPABILITY');
          }
        }
        return registerCriteria(this.store, args.plan, { actor: 'mcp-client', trustedRunners: this.config.parityRunners });
      });
      case 'debug_import_attestation': return this.jobs.submit(name, args, async (signal, phase) => {
        phase('prepare');
        const criteriaRef = args.artifact.payload.criteriaRef;
        const { contract } = await this.store.getCriteria(criteriaRef);
        const artifact = validatedAttestation(args.artifact, criteriaRef, contract, this.config.parityRunners);
        signal.throwIfAborted();
        return { ...await this.store.saveAttestation(artifact), status: 'complete' };
      });
      case 'debug_app': return this.jobs.submit(name, args, async (signal, phase) => {
        phase('analyze');
        const session = this.getSession(args.sessionId);
        const result = args.operation === 'list' ? await session.connection.application.list(args.sessionId, signal)
          : await session.connection.application.read(args.sessionId, args.toolRef, signal);
        return { application: result, status: 'complete' };
      });
      case 'debug_compare': return this.jobs.submit(name, args, async (signal, phase) => {
        phase('compare');
        const registered = args.criteriaRef ? await this.store.getCriteria(args.criteriaRef) : undefined;
        if (registered && (args.schemaVersion !== undefined || args.metricIds || args.matching)) throw new DebuggerError('CRITERIA_IMMUTABLE');
        const binding = registered ? validateRegisteredSeries(registered, args.criteriaRef,
          await this.store.getCriteriaAttempts(args.criteriaRef), args.baselineRunIds, args.currentRunIds) : undefined;
        const options = registered ? criteriaComparisonOptions(registered)
          : { metricIds: args.metricIds, schemaVersion: args.schemaVersion, matching: args.matching };
        const baseline = [];
        const current = [];
        for (const [arm, ids, items] of [['baseline', args.baselineRunIds, baseline], ['current', args.currentRunIds, current]]) {
          for (const id of ids) {
            signal.throwIfAborted();
            if (options.schemaVersion !== 2) {
              items.push(await this.offlineReport(id));
            } else {
              const manifest = await this.store.getRun(id);
              if (registered) assertRegisteredAttempt(registered, binding, manifest, arm, items.length + 1);
              const evidence = manifest.artifacts.some(item => item.kind === 'evidence') ? await this.store.getEvidence(id) : undefined;
              const entry = { manifest, evidence, phasePlan: registered?.contract.phasePlan, assertionIds: registered?.contract.assertionIds };
              items.push({ ...entry, assessed: assessRunMetrics(entry, options.metricIds) });
            }
          }
        }
        const comparison = { ...compare(baseline, current, options), ...binding };
        signal.throwIfAborted();
        return { ...await this.store.saveComparison(comparison), comparability: comparison.comparability.status, status: 'complete' };
      });
      case 'debug_verify': return this.jobs.submit(name, args, async (signal, phase) => {
        phase('verify');
        const comparison = await this.store.getComparison(args.comparisonId);
        if (comparison.criteriaRef !== args.criteriaRef) throw new DebuggerError('CRITERIA_IMMUTABLE');
        const registered = args.criteriaRef ? await this.store.getCriteria(args.criteriaRef) : undefined;
        const attestations = [];
        for (const ref of args.attestationRefs ?? []) {
          signal.throwIfAborted();
          const raw = await this.store.getAttestation(ref);
          attestations.push({ ref, artifact: validatedAttestation(raw, args.criteriaRef, registered.contract, this.config.parityRunners) });
        }
        const verification = registered
          ? decideRegistered(comparison, registered, args.criteriaRef, { requireBuild: true, attestations })
          : verify(comparison, args.criteria, args.intervention);
        signal.throwIfAborted();
        return { ...await this.store.saveVerification(verification), verdict: verification.verdict ?? verification.status, comparisonId: args.comparisonId, status: 'complete' };
      });
      case 'debug_export': return this.jobs.submit(name, args, async (signal, phase) => {
        phase('export');
        signal.throwIfAborted();
        return { ...await this.store.exportRuns(args.runIds, { includeRaw: args.includeRaw }), status: 'complete' };
      });
      default: throw new DebuggerError('INVALID_ARGUMENT');
    }
  }

  async readResource(uri) {
    const attestation = /^debug:\/\/attestations\/(attestation-[a-f0-9]{64})$/.exec(uri);
    if (attestation) return { mimeType: 'application/json', value: await this.store.getAttestation(attestation[1]) };
    if (uri === 'debug://usage') return { mimeType: 'application/json', value: await this.audit.summary() };
    if (uri === 'debug://guide') return { mimeType: 'text/plain', text: guide };
    if (uri === 'debug://index') return { mimeType: 'application/json', value: await this.store.index() };
    if (uri === 'debug://capabilities') return { mimeType: 'application/json', value: await this.capabilities() };
    const criteria = /^debug:\/\/criteria\/(criteria-[a-f0-9]{64})$/.exec(uri);
    if (criteria) {
      const criteriaRef = criteria[1];
      const { amendmentReason: _reason, ...registered } = await this.store.getCriteria(criteriaRef);
      return { mimeType: 'application/json', value: { ...registered, criteriaRef, attempts: await this.store.getCriteriaAttempts(criteriaRef) } };
    }
    const verification = /^debug:\/\/verifications\/(verification-[a-f0-9]{64})(\/markdown)?$/.exec(uri);
    if (verification) {
      const value = await this.store.getVerification(verification[1]);
      if (!verification[2]) {
        const { intervention, ...body } = value;
        return { mimeType: 'application/json', value: {
          ...body, ...(intervention && { intervention: { revisionsMatch: intervention.revisionsMatch } }),
        } };
      }
      if (value.schemaVersion !== 2) throw new DebuggerError('ARTIFACT_NOT_FOUND');
      return { mimeType: 'text/markdown', text: verificationMarkdown(value) };
    }
    const run = /^debug:\/\/runs\/(run-[a-f0-9-]{36})\/(manifest|report)$/.exec(uri);
    if (!run) throw new DebuggerError('INVALID_ARGUMENT');
    const [, id, view] = run;
    return { mimeType: 'application/json', value: view === 'manifest' ? publicManifest(await this.store.getRun(id)) : await this.store.getReport(id) };
  }

  shutdown() {
    this.closing ??= (async () => {
      try {
        this.memoryReadActive?.controller.abort();
        await this.memoryReadActive?.query.catch(() => {});
        await this.jobs.shutdown();
      }
      finally {
        const session = this.session;
        this.session = undefined;
        try { await session?.connection.close(); }
        finally {
          try { await this.audit.close(); }
          finally { await this.store.close(); }
        }
      }
    })();
    return this.closing;
  }
}
