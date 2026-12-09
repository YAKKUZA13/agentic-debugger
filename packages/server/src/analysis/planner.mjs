import { z } from 'zod';
import { graphicsWorkerCapabilities } from '../graphics-worker.mjs';
import { cpuCaptureProfile, cpuVersion } from '../cpu-profile.mjs';
import { semanticHash } from '../evidence/index.mjs';
import { baselineProfile, baselineProfileVersion, captureModes, directTraceProfile, directTraceVersion, tracePolicyFingerprint, traceProfiles } from '../trace-capture.mjs';
import { allocationBudgetSchema, allocationInclusion, allocationInterval, allocationPreflight, allocationVersion } from '../memory-contract.mjs';
import { identifier } from '../scenario.mjs';
import { assessRunMetrics } from './comparison.mjs';
import { applicationRelation, buildEvidenceGraph } from './evidence-graph.mjs';
import { criteriaRefSchema } from './criteria.mjs';

export const plannerVersion = 'capture-planner-v1.1';
const captureNeeds = {
  baseline: ['event-timing', 'network', 'runtime'],
  cpu: ['cdp-cpu'],
  trace: ['chrome-trace', 'perfetto-layout'],
  memorySamples: ['allocation-profile'],
  memoryHeap: ['heap-retention'],
};

function descriptor(id, version, provides, requires, resourceClass, { intrusive = false, tool = 'debug_record', args, scope, tracePolicy, requiredInputs = [] } = {}) {
  const shape = { id, version, provides, requires, resourceClass, scope: scope ?? 'document', intrusive, tool, args: args ?? { capture: id }, requiredInputs, ...(tracePolicy && { tracePolicy, tracePolicyFingerprint: tracePolicyFingerprint(id) }) };
  return Object.freeze({ ...shape, fingerprint: 'profile-' + semanticHash(shape) });
}

const profiles = Object.freeze({
  [baselineProfile]: descriptor(baselineProfile, baselineProfileVersion, captureNeeds.baseline, ['baseline'], 'light'),
  [cpuCaptureProfile]: descriptor(cpuCaptureProfile, cpuVersion, captureNeeds.cpu, ['cdpCpu'], 'exclusive', { intrusive: true, scope: 'isolate' }),
  [directTraceProfile]: descriptor(directTraceProfile, directTraceVersion, captureNeeds.trace, ['cdpTrace', 'perfetto'], 'exclusive',
    { intrusive: true, scope: 'browser' }),
  ...Object.fromEntries(Object.entries(traceProfiles).filter(([id]) => id !== directTraceProfile).map(([id, tracePolicy]) => [
    id, descriptor(id, tracePolicy.version, {
      'trace-interaction-v1': ['chrome-trace'], 'trace-layout-v1': ['perfetto-layout'],
      'trace-gc-v1': ['raw-gc-trace'],
    }[id], [tracePolicy.capability, 'perfetto'], 'exclusive',
    { intrusive: true, scope: tracePolicy.scope, tracePolicy }),
  ])),
  standard: descriptor('standard', 'devtools-standard-v1', captureNeeds.trace, ['chrome', 'devtools', 'perfetto'], 'exclusive',
    { intrusive: true, scope: 'browser' }),
  extended: descriptor('extended', 'devtools-extended-v1', [...captureNeeds.trace, 'browser-loaf', 'application-observations'],
    ['chrome', 'devtools', 'perfetto'], 'exclusive', { intrusive: true, scope: 'browser' }),
  allocations: descriptor('allocations', allocationVersion, captureNeeds.memorySamples, ['cdpMemory'], 'exclusive',
    { intrusive: true, scope: 'isolate', tool: 'debug_memory', args: { mode: 'sampling' },
      requiredInputs: ['same-document scenario', 'sampling interval and GC inclusion policy', 'private artifact budget'] }),
  heap: descriptor('heap', 'three-snapshot-v1', captureNeeds.memoryHeap, ['cdpMemory'], 'exclusive',
    { intrusive: true, scope: 'isolate', tool: 'debug_memory', args: { mode: 'three-snapshots' },
      requiredInputs: ['same-document load and inverse cleanup', 'consistent GC policy', 'private snapshot budget'] }),
});

const focusHypotheses = {
  responsiveness: 'interaction-delay', cpu: 'cpu-compute', network: 'network-latency',
  memory: 'retention', layout: 'layout-overlap', graphics: 'gpu-stall', worker: 'worker-queue',
  application: 'application-semantics', verification: 'change-verification',
};
const extendedSources = graphicsWorkerCapabilities();
const hypotheses = {
  'interaction-delay': { metric: 'event-timing', profile: baselineProfile, queryId: 'interaction.breakdown' },
  'cpu-compute': { metric: 'cpu.sample.weight', profile: cpuCaptureProfile, queryId: 'cpu.topFunctions' },
  'network-latency': { metric: 'network.duration.max', profile: baselineProfile, queryId: 'network.slowest' },
  'retention': { metric: 'heap-retention', profile: 'heap' },
  'allocation-pressure': { metric: 'allocation-profile', profile: 'allocations' },
  'interaction-trace': { metric: 'chrome-trace', profile: 'trace-interaction-v1' },
  'gc-investigation': { metric: 'raw-gc-trace', profile: 'trace-gc-v1' },
  'layout-overlap': { metric: 'perfetto-layout', profile: 'trace-layout-v1', queryId: 'layout.events' },
  'gpu-stall': { metric: 'gpu-command-timing', unavailable: extendedSources.gpuTimers.reason, inventory: 'graphicsInventory' },
  'worker-queue': { metric: 'worker-message-dependency', unavailable: extendedSources.workerMessages.reason, inventory: 'workerInventory' },
  'application-semantics': { metric: 'webmcp-snapshot', queryId: 'app.operations', capability: 'webmcp' },
  'change-verification': { metric: 'registered-criteria', profile: baselineProfile },
};

export const plannerSchema = z.strictObject({
  focus: z.enum(Object.keys(focusHypotheses)).default('responsiveness'),
  hypothesis: z.enum(Object.keys(hypotheses)).optional(),
  runId: identifier.optional(),
  criteriaRef: criteriaRefSchema.optional(),
  sessionId: identifier.optional(),
  budget: z.strictObject({ maxPasses: z.int().min(0).max(5), captureMs: z.int().min(250).max(20_000),
    totalCaptureMs: z.int().min(0).max(100_000) }).prefault({ maxPasses: 2, captureMs: 3000, totalCaptureMs: 6000 }),
  allowIntrusive: z.boolean().default(false),
  performanceVerification: z.boolean().default(false),
  allocation: z.strictObject({
    inclusion: allocationInclusion.default('live-only'), samplingInterval: allocationInterval.default(32768),
    budget: allocationBudgetSchema.optional(),
  }).prefault({}),
  requestedProfiles: z.array(z.enum([...captureModes, 'allocations', 'heap'])).max(5).default([]),
});

const available = status => ['available', 'experimental'].includes(status);

function graphReadiness(manifest, evidence, application) {
  const graph = buildEvidenceGraph(manifest, evidence);
  const methodId = application ? applicationRelation : 'frame.layout';
  const completePair = row => row.coverageRefs?.length === 2 &&
    row.coverageRefs.every(ref => ref.status === 'complete');
  const links = graph.links.filter(row => row.methodId === methodId);
  const match = links.find(application
    ? row => row.coverageRefs.some(ref => ref.sourceId === 'webmcp-snapshot') : completePair);
  const counters = graph.counterevidence.filter(row => row.methodId === methodId);
  const disjoint = !application && !graph.limited && !links.length && counters.every(row => row.reason === 'DISJOINT' && completePair(row))
    ? counters[0] : undefined;
  const detail = match || disjoint || counters.find(row => row.evidenceRefs?.length);
  let reason = application ? 'No saved WebMCP span has a proven parent operation'
    : 'No frame-to-layout pair has verified windows and complete scoped coverage';
  if (match) reason = application ? 'The saved snapshot explicitly associates a span with its parent operation'
    : 'The saved frame and layout observations overlap with complete scoped coverage';
  if (disjoint) reason = 'The saved frame and layout pair is disjoint with complete scoped coverage';
  return {
    status: match || disjoint ? 'available' : 'unavailable',
    reason,
    refs: detail?.evidenceRefs ?? [],
    graph: { graphHash: graph.graphHash, methodId,
      parameters: { graphView: match ? 'links' : 'counterevidence',
        ...(detail && { graphFocus: detail.evidenceRefs[match && application ? 1 : 0].observationId }) } },
  };
}

function evidenceReadiness(entry, hypothesis) {
  if (!entry?.evidence) return { status: 'unavailable', reason: 'No immutable run evidence was supplied' };
  const { evidence, manifest } = entry;
  if (['cpu.sample.weight', 'network.duration.max'].includes(hypothesis.metric)) {
    const value = assessRunMetrics(entry, [hypothesis.metric])[hypothesis.metric];
    return { status: value.eligibility === 'eligible' ? 'available' : 'unavailable',
      reason: value.reasons.join(', ') || 'The declared metric is eligible in its recorded scope', refs: value.sourceRefs };
  }
  if (['perfetto-layout', 'webmcp-snapshot'].includes(hypothesis.metric) &&
      ['completed', 'partial'].includes(manifest.status)) {
    return graphReadiness(manifest, evidence, hypothesis.metric === 'webmcp-snapshot');
  }
  const sources = evidence.coverage.filter(row => row.sourceId === hypothesis.metric);
  const known = sources.filter(row => row.status === 'complete' && !(row.droppedCount > 0) &&
    Object.keys(row.scope).length > 0);
  if (!known.length || !['completed', 'partial'].includes(manifest.status)) {
    return { status: 'unavailable', reason: 'The run lacks complete scoped evidence for this hypothesis' };
  }
  return { status: 'available', reason: 'The saved source has scoped coverage for offline inspection',
    refs: [{ artifactId: evidence.artifactId, sourceId: hypothesis.metric }] };
}

function offlineActions(entry, known, hypothesis) {
  if (!entry?.evidence) return [];
  const { manifest, evidence } = entry;
  const actions = [];
  if (hypothesis.queryId) actions.push({
    tool: 'debug_query', runId: manifest.runId, queryId: hypothesis.queryId,
    reason: known.reason, status: known.status, refs: known.refs ?? [],
  });
  const related = ['event-timing', 'perfetto-layout'].includes(hypothesis.metric);
  if (known.graph || (related && evidence.clocks.some(clock => clock.status === 'verified') &&
      evidence.observations.some(item => item.sourceId === 'chrome-trace' || item.sourceId === 'perfetto-layout'))) {
    actions.push({ tool: 'debug_query', runId: manifest.runId, queryId: 'evidence.graph',
      reason: 'Review saved associations and counterevidence before recording another pass', status: 'available',
      ...(known.graph && { ...known.graph, refs: known.refs }) });
  }
  if (hypothesis.metric === 'cpu.sample.weight' && known.status === 'available') {
    actions.push({ tool: 'debug_query', runId: manifest.runId, queryId: 'cpu.callStacks',
      reason: 'The current immutable profile already supports bounded stack inspection', status: 'available' });
  }
  return actions;
}

function pairConflicts(candidates) {
  const checks = [];
  for (const [index, left] of candidates.entries()) {
    for (const right of candidates.slice(index + 1)) {
      if (![left, right].some(item => item.resourceClass === 'exclusive')) continue;
      checks.push({ profiles: [left.id, right.id], resource: 'owned-browser-and-host',
        policy: 'separate-passes', reason: 'These collectors must not share a measurement interval' });
    }
  }
  return checks;
}

function passStatus(profile, context, args, consumed, admitted, captureMs) {
  if (context.readOnly) return { status: 'unavailable', prerequisites: ['write-enabled owner session'] };
  const missing = profile.requires.filter(dependency => !available(context.backends[dependency]?.status));
  if (missing.length) return { status: 'unavailable', prerequisites: missing };
  if (admitted >= args.budget.maxPasses || consumed + captureMs > args.budget.totalCaptureMs) {
    return { status: 'over-budget', prerequisites: ['a larger declared pass or capture-time budget'] };
  }
  if (profile.intrusive && !args.allowIntrusive) return { status: 'requires-permission', prerequisites: ['explicit separate diagnostic phase'] };
  if (!context.sessionId) return { status: 'needs-session', prerequisites: ['compatible authorized browser session'] };
  if (context.busy) return { status: 'wait-for-resource', prerequisites: ['idle owned browser measurement slot'] };
  if (profile.requires.some(dependency => context.backends[dependency]?.status === 'experimental')) {
    return { status: 'needs-preflight', prerequisites: ['runtime support probe in the owned session'] };
  }
  return { status: 'ready', prerequisites: [] };
}

export function planCapture(raw, context) {
  const args = plannerSchema.parse(raw);
  const hypothesisId = args.hypothesis ?? focusHypotheses[args.focus];
  const hypothesis = hypotheses[hypothesisId];
  const verification = hypothesisId === 'change-verification' || args.performanceVerification;
  const known = evidenceReadiness(context.entry, hypothesis);
  const offline = offlineActions(context.entry, known, hypothesis);
  const unmeasurable = [];
  const verificationProfile = verification ? context.criteria?.contract.captureProfile : undefined;
  if (verification && !verificationProfile) {
    unmeasurable.push({ evidence: 'registered-criteria', reason: 'Register criteria and preserve matching capture profiles before final verification' });
  }
  if (hypothesis.unavailable || (known.status !== 'available' && hypothesis.capability &&
      !available(context.backends[hypothesis.capability]?.status))) {
    unmeasurable.push({ evidence: hypothesis.metric, reason: hypothesis.unavailable ?? 'Approved application tool support is unavailable' });
  }
  if (hypothesis.metric === 'webmcp-snapshot' && !unmeasurable.length && known.status !== 'available' &&
      !args.requestedProfiles.includes('extended')) {
    unmeasurable.push({ evidence: hypothesis.metric,
      reason: 'Inspect the approved application diagnostics first. Request extended explicitly for a separate diagnostic capture if needed.' });
  }
  const primary = verification ? verificationProfile : unmeasurable.length || known.status === 'available' ? undefined : hypothesis.profile;
  const candidates = [...new Set([primary, ...args.requestedProfiles].filter(id => id && Object.hasOwn(profiles, id)))].map(id => profiles[id]);
  const conflicts = pairConflicts(candidates);
  const passes = [];
  let consumed = 0;
  let admitted = 0;
  for (const [index, candidate] of candidates.entries()) {
    const profile = candidate.id === 'allocations'
      ? descriptor(candidate.id, candidate.version, candidate.provides, candidate.requires, candidate.resourceClass, {
        ...candidate, args: { mode: 'sampling', ...args.allocation },
      }) : candidate;
    const phase = verification && profile.id === verificationProfile ? 'verification' : profile.resourceClass === 'light' ? 'baseline' : 'diagnostic';
    const captureMs = Math.min(args.budget.captureMs, profile.tracePolicy?.maxDurationMs ?? Infinity);
    const allocation = profile.id === 'allocations'
      ? allocationPreflight({ ...args.allocation, durationMs: captureMs }) : undefined;
    let provided;
    if (args.performanceVerification && phase === 'verification' && profile.intrusive) {
      provided = { status: 'incompatible', prerequisites: ['criteria for a nonintrusive verification phase'] };
    } else {
      provided = passStatus(profile, context, args, consumed, admitted, captureMs);
    }
    if (allocation?.violation && ['ready', 'needs-preflight', 'requires-permission', 'needs-session', 'wait-for-resource'].includes(provided.status)) {
      provided = { status: 'over-budget', prerequisites: ['Register a separate pass with a shorter workload window or a larger sampling interval'] };
    }
    passes.push({ order: index + 1, profile, phase, ...provided, captureMs,
      ...(allocation && { allocation }) });
    if (['ready', 'needs-preflight', 'wait-for-resource', 'requires-permission', 'needs-session'].includes(provided.status)) {
      consumed += captureMs;
      admitted += 1;
    }
  }
  const missing = known.status === 'available' ? [] : [{ evidence: hypothesis.metric, reason: known.reason,
    ...(known.refs?.length && { refs: known.refs }) }];
  return {
    schemaVersion: 1, plannerVersion, focus: args.focus, hypothesis: hypothesisId,
    status: !passes.length && known.status === 'available' ? 'offline-evidence-available'
      : passes.some(pass => ['ready', 'needs-preflight'].includes(pass.status)) ? 'suggested-passes' : 'missing-prerequisites',
    offline, passes, conflicts, missing, unmeasurable,
    budget: { ...args.budget, plannedCaptureMs: consumed, plannedPasses: admitted },
    limitations: ['Capture-time budgets exclude setup and cleanup. Passes are recommendations and do not execute actions.',
      'Observer overhead is unmeasured for the recommended workload. Apply the separate measurement lease before executing diagnostic passes.',
      ...(hypothesis.inventory && available(context.backends[hypothesis.inventory]?.status)
        ? [extendedSources[hypothesis.inventory].provenance] : [])],
  };
}
