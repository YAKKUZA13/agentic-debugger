import { codepointCompare, evidenceError, semanticHash } from '../evidence/index.mjs';
import { intervalUnionMs, transformClock } from './timing.mjs';
import { pageEvidenceRows } from './query-page.mjs';

export const graphVersion = 'evidence-graph-v2.2';
const maxNodes = 20_000;
const maxPairs = 100_000;
const maxLinks = 8192;
const maxCounterevidence = 2048;

const normalizedTimingMethods = new Set(['event-timing-boundaries', 'event-timing-processingStart-minus-startTime']);
const relationRules = [
  { id: 'interaction.wait-task', left: row => row.kind === 'interaction' && row.sourceId === 'event-timing',
    right: row => row.kind === 'task' && ['long-task', 'chrome-trace'].includes(row.sourceId) && row.data?.mainThread === true,
    wait: true },
  { id: 'frame.layout', left: row => row.kind === 'frame' && row.sourceId === 'browser-loaf',
    right: row => row.kind === 'layout' && row.sourceId === 'perfetto-layout' && row.data?.mainThread === true },
  { id: 'frame.gc', left: row => row.kind === 'frame' && row.sourceId === 'browser-loaf',
    right: row => ['gc', 'task'].includes(row.kind) && row.sourceId === 'perfetto-gc' && row.data?.mainThread === true },
];

export const applicationRelation = 'app.operation-span';
const applicationSources = new Set(['legacy-snapshot', 'webmcp-snapshot']);

const excluded = Object.freeze({
  PARENT_UNVERIFIED: 'No unique in-artifact operation reference matched the span identity and scope.',
  NO_RIGHT_SOURCE: 'No eligible companion source covered the required scope.',
  COVERAGE_UNAVAILABLE: 'Required scope coverage was missing or unavailable.',
  THREAD_MISMATCH: 'The two observations identified different threads.',
  CLOCK_UNVERIFIED: 'An explicit verified time mapping was required.',
  WINDOW_UNAVAILABLE: 'A required start or end boundary was missing or invalid.',
  DISJOINT: 'The verified windows did not intersect.',
  UNCERTAIN_OVERLAP: 'Clock uncertainty precluded a guaranteed temporal intersection.',
});

function nanoseconds(milliseconds) {
  const relative = Math.round(milliseconds * 1_000_000);
  return Number.isSafeInteger(relative) ? BigInt(relative).toString() : undefined;
}

function clockScope(context, interval) {
  const { clockId, targetId, documentId, threadId } = context;
  return { clockId, targetId, documentId, threadId,
    startNs: nanoseconds(interval.startMs), endNs: nanoseconds(interval.endMs) };
}

function nativeWindow(row) {
  const start = row.data?.nativeStartNs;
  const duration = row.data?.nativeDurationNs;
  if (typeof start === 'string' && typeof duration === 'string' &&
      /^\d{1,20}$/.test(start) && /^\d{1,20}$/.test(duration)) {
    return { startNs: start, endNs: (BigInt(start) + BigInt(duration)).toString() };
  }
}

function evidenceRef(artifactId, observationId) {
  return { artifactId, observationId };
}

function graphNode(manifest, artifactId, observation) {
  const scope = {
    runId: manifest.runId, scenarioHash: manifest.scenarioHash,
    ...clockScope(observation.context, observation),
  };
  return {
    id: 'node-' + semanticHash([graphVersion, artifactId, observation.id, observation.sourceId, scope]),
    kind: observation.kind, sourceId: observation.sourceId, scope,
    evidenceRef: evidenceRef(artifactId, observation.id),
    nativeWindow: nativeWindow(observation),
  };
}

function coversObservation(item, observation) {
  return Object.entries(item.scope).every(([key, value]) => observation.context[key] === value) &&
    (!item.interval || (observation.context.clockId === item.interval.clockId &&
      observation.startMs >= item.interval.startMs && observation.endMs <= item.interval.endMs));
}

function matchingCoverage(rows = [], observation) {
  return rows.find(item => Object.keys(item.scope).length > 0 && coversObservation(item, observation));
}

function completeCoverage(row) {
  return row.status === 'complete' && !row.droppedCount && !row.pendingCount;
}

function coverageRef(evidence, row) {
  return { artifactId: evidence.artifactId, sourceId: row.sourceId, scopeHash: semanticHash(row.scope),
    coverageHash: semanticHash(row), status: row.status === 'complete' && !completeCoverage(row) ? 'partial' : row.status };
}

function scopeKey(observation) {
  const { targetId, documentId } = observation.context;
  return targetId && documentId ? semanticHash([targetId, documentId]) : undefined;
}

function rightGroups(observations) {
  const groups = new Map();
  for (const observation of observations) {
    const key = scopeKey(observation);
    if (!key) continue;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(observation);
  }
  return groups;
}

function bounds(row, wait) {
  const start = row.startMs;
  let end = row.endMs;
  if (wait) {
    const metric = row.metrics.inputDelay;
    if (metric?.status !== 'measured' || metric.unit !== 'ms' || !normalizedTimingMethods.has(metric.method) ||
        !Number.isFinite(metric.value) || metric.value < 0 || !Number.isFinite(end) ||
        start + metric.value > end + Math.min(row.data?.precisionMs ?? 0, 16)) return undefined;
    end = start + metric.value;
  }
  return Number.isFinite(start) && Number.isFinite(end) && end >= start ? { start, end } : undefined;
}

function compareWindow(evidence, clocks, left, right, wait) {
  if (left.context.threadId && right.context.threadId && left.context.threadId !== right.context.threadId) {
    return { reason: 'THREAD_MISMATCH' };
  }
  const leftClock = clocks.get(left.context.clockId);
  const rightClock = clocks.get(right.context.clockId);
  if (leftClock?.status !== 'verified' || rightClock?.status !== 'verified') return { reason: 'CLOCK_UNVERIFIED' };
  const sharedReference = leftClock.referenceClockId;
  if (leftClock !== rightClock && sharedReference && sharedReference === rightClock.referenceClockId &&
      clocks.get(sharedReference)?.status !== 'verified') return { reason: 'CLOCK_UNVERIFIED' };
  const transform = transformClock(evidence, right.context.clockId, left.context.clockId);
  if (!transform || !Number.isFinite(transform.offsetMs) ||
      !Number.isFinite(transform.uncertaintyMs) || transform.uncertaintyMs < 0) return { reason: 'CLOCK_UNVERIFIED' };
  const before = bounds(left, wait);
  const companion = bounds(right, false);
  if (!before || !companion) return { reason: 'WINDOW_UNAVAILABLE' };

  const start = companion.start + transform.offsetMs;
  const end = companion.end + transform.offsetMs;
  const guaranteedStart = Math.max(before.start, start + transform.uncertaintyMs);
  const guaranteedEnd = Math.min(before.end, end - transform.uncertaintyMs);
  if (guaranteedEnd > guaranteedStart) return { range: [guaranteedStart, guaranteedEnd], transform };

  const possibleStart = Math.max(before.start, start - transform.uncertaintyMs);
  const possibleEnd = Math.min(before.end, end + transform.uncertaintyMs);
  return { reason: possibleEnd > possibleStart ? 'UNCERTAIN_OVERLAP' : 'DISJOINT' };
}

function edgeFor(nodes, manifest, rule, left, right, coverageRefs, window) {
  const from = nodes.get(left.id);
  const to = nodes.get(right.id);
  const [startMs, endMs] = window.range;
  const mappingId = 'mapping-' + semanticHash([left.context.clockId, right.context.clockId, window.transform]);
  return {
    id: 'link-' + semanticHash([graphVersion, rule.id, from.id, to.id, window.range, mappingId]),
    fromRef: from.id, toRef: to.id, kind: 'overlaps', status: 'derived', methodId: rule.id, methodVersion: graphVersion,
    scope: { runId: manifest.runId, scenarioHash: manifest.scenarioHash,
      ...clockScope({ ...left.context, threadId: left.context.threadId ?? right.context.threadId }, { startMs, endMs }), mappingId },
    overlapMs: endMs - startMs, uncertaintyMs: window.transform.uncertaintyMs,
    evidenceRefs: [from.evidenceRef, to.evidenceRef], coverageRefs,
    limitations: ['Temporal overlap supports a candidate contributor. Scheduling and causation are unverified.'],
  };
}

function counterFor(nodes, rule, observation, reason, companion) {
  const node = nodes.get(observation.id);
  const other = companion && nodes.get(companion.id);
  return {
    id: 'counter-' + semanticHash([graphVersion, rule.id, node.id, reason, other?.id]), methodId: rule.id, reason,
    detail: excluded[reason], scope: node.scope, evidenceRefs: [node.evidenceRef, ...(other ? [other.evidenceRef] : [])],
  };
}

function operationSpanEdges(evidence, observations, coverageBySource, nodes, links, recordCounter) {
  const byId = new Map(observations.map(item => [item.id, item]));
  const rule = { id: applicationRelation };
  for (const span of observations) {
    if (span.kind !== 'app-span' || !applicationSources.has(span.sourceId)) continue;
    if (links.length >= maxLinks) return false;
    const refs = span.sourceRefs.filter(ref => ref.observationId);
    const parent = refs.length === 1 && refs[0].artifactId === evidence.artifactId
      ? byId.get(refs[0].observationId) : undefined;
    const coverage = parent && coverageBySource[span.sourceId]?.find(row => row.adapterVersion === '1' &&
      coversObservation(row, parent) && coversObservation(row, span));
    if (!coverage || parent?.kind !== 'app-operation' || parent.sourceId !== span.sourceId ||
        !span.data?.originalOperationId || span.data.originalOperationId !== parent.data?.originalOperationId ||
        !['clockId', 'targetId', 'documentId', 'threadId'].every(key => span.context[key] === parent.context[key]) ||
        !Number.isFinite(span.startMs) || !Number.isFinite(parent.startMs) || span.startMs < parent.startMs ||
        (parent.endMs !== undefined && (span.endMs === undefined || span.endMs > parent.endMs))) {
      recordCounter(counterFor(nodes, rule, span, 'PARENT_UNVERIFIED'));
      continue;
    }
    const from = nodes.get(parent.id);
    const to = nodes.get(span.id);
    links.push({
      id: 'link-' + semanticHash([graphVersion, rule.id, from.id, to.id]),
      fromRef: from.id, toRef: to.id, kind: 'contains-span', status: 'derived',
      methodId: rule.id, methodVersion: graphVersion, scope: to.scope,
      evidenceRefs: [from.evidenceRef, to.evidenceRef], coverageRefs: [coverageRef(evidence, coverage)],
      limitations: ['The application reported this parent relationship in one snapshot. Recorder history may be incomplete.'],
    });
  }
  return true;
}

function sourceCounter(rule) {
  return { methodId: rule.id, reason: 'NO_LEFT_SOURCE', detail: 'The initiating source had no scoped observations.' };
}

export function buildEvidenceGraph(manifest, evidence) {
  if (!manifest || manifest.runId !== evidence?.runId || typeof manifest.scenarioHash !== 'string' || !manifest.scenarioHash) {
    throw evidenceError('INVALID_ARGUMENT', 'Graph requires a verified matching run and scenario');
  }
  if (evidence.observations.length > maxNodes) {
    throw evidenceError('LIMIT_EXCEEDED', 'Graph observation budget exceeded');
  }
  const observations = [...evidence.observations].sort((a, b) => codepointCompare(a.id, b.id));
  const nodes = new Map(observations.map(item => [item.id, graphNode(manifest, evidence.artifactId, item)]));
  const clocks = new Map(evidence.clocks.map(item => [item.clockId, item]));
  const coverage = [...evidence.coverage].sort((a, b) =>
    Number(completeCoverage(b)) - Number(completeCoverage(a)) || codepointCompare(semanticHash(a), semanticHash(b)));
  const coverageBySource = Object.groupBy(coverage.filter(item => ['complete', 'partial'].includes(item.status)), item => item.sourceId);
  const allCoverage = new Map(observations.map(item => [item.id, matchingCoverage(coverageBySource[item.sourceId], item)]));
  const coverageFor = row => allCoverage.get(row.id);
  const links = [];
  const counterevidence = [];
  const overlapSummaries = [];
  let checkedPairs = 0;
  let limited = false;

  function recordCounter(row) {
    if (counterevidence.length === maxCounterevidence) {
      limited = true;
      return;
    }
    counterevidence.push(row);
  }

  for (const rule of relationRules) {
    const leftRows = observations.filter(rule.left);
    const grouped = rightGroups(observations.filter(rule.right));
    if (!leftRows.length) recordCounter(sourceCounter(rule));
    for (const left of leftRows) {
      if (checkedPairs >= maxPairs || links.length >= maxLinks) {
        limited = true;
        break;
      }
      if (!coverageFor(left)) {
        recordCounter(counterFor(nodes, rule, left, 'COVERAGE_UNAVAILABLE'));
        continue;
      }
      const rightRows = grouped.get(scopeKey(left)) ?? [];
      if (!rightRows.length) {
        recordCounter(counterFor(nodes, rule, left, 'NO_RIGHT_SOURCE'));
        continue;
      }
      const reasons = new Set();
      const bounds = [];
      for (const right of rightRows) {
        if (checkedPairs >= maxPairs || links.length >= maxLinks) {
          limited = true;
          break;
        }
        checkedPairs += 1;
        const window = coverageFor(right) ? compareWindow(evidence, clocks, left, right, rule.wait) : { reason: 'COVERAGE_UNAVAILABLE' };
        if (window.reason) {
          const key = window.reason === 'DISJOINT' && (!completeCoverage(coverageFor(left)) || !completeCoverage(coverageFor(right)))
            ? 'partial-disjoint' : window.reason;
          if (!reasons.has(key)) recordCounter({ ...counterFor(nodes, rule, left, window.reason, right),
            coverageRefs: [coverageFor(left), coverageFor(right)].filter(Boolean).map(row => coverageRef(evidence, row)),
          });
          reasons.add(key);
          continue;
        }
        const coverageRefs = [coverageFor(left), coverageFor(right)].map(row => coverageRef(evidence, row));
        links.push(edgeFor(nodes, manifest, rule, left, right, coverageRefs, window));
        bounds.push(window.range);
      }
      if (bounds.length) overlapSummaries.push({
        nodeRef: nodes.get(left.id).id, evidenceRef: evidenceRef(evidence.artifactId, left.id),
        methodId: rule.id, intervalUnionMs: intervalUnionMs(bounds), overlappingPairs: bounds.length,
      });
    }
  }

  if (!operationSpanEdges(evidence, observations, coverageBySource, nodes, links, recordCounter)) limited = true;

  const body = {
    schemaVersion: 2, graphVersion, runId: manifest.runId, scenarioHash: manifest.scenarioHash,
    input: { artifactId: evidence.artifactId, sha256: semanticHash({
      ...evidence, observations,
      coverage: [...evidence.coverage].sort((a,b) => codepointCompare(semanticHash(a), semanticHash(b))),
      clocks: [...evidence.clocks].sort((a,b) => codepointCompare(a.clockId, b.clockId)),
    }) },
    nodes: [...nodes.values()].sort((a, b) => codepointCompare(a.id, b.id)),
    links: links.sort((a, b) => codepointCompare(a.id, b.id)), counterevidence, overlapSummaries, checkedPairs, limited,
    limitations: [
      'Graph links require a supported rule and evidence from the same recorded run.',
      'Grouped CPU, allocation, retention, worker and network dependency relationships require additional source-specific proof.',
      ...(limited ? ['The graph work or output budget was reached.'] : []),
    ],
  };
  return { ...body, graphHash: semanticHash(body) };
}

export function queryEvidenceGraph(manifest, evidence, parameters = {}, { limit = 50, cursor } = {}) {
  const { graphView = 'links', graphFocus, topK = 1000 } = parameters;
  if (!['links', 'nodes', 'counterevidence', 'overlap'].includes(graphView) ||
      Object.keys(parameters).some(key => !['graphView', 'graphFocus', 'topK'].includes(key)) ||
      (graphFocus !== undefined && (typeof graphFocus !== 'string' || !/^[a-zA-Z0-9._:-]{1,128}$/.test(graphFocus))) ||
      !Number.isSafeInteger(limit) || limit < 1 || limit > 1000 ||
      !Number.isSafeInteger(topK) || topK < 1 || topK > 1000 ||
      (cursor !== undefined && (typeof cursor !== 'string' || cursor.length > 200))) {
    throw evidenceError('INVALID_ARGUMENT', 'Invalid bounded graph query arguments');
  }
  const graph = buildEvidenceGraph(manifest, evidence);
  const focused = graph.nodes.find(node => node.id === graphFocus || node.evidenceRef.observationId === graphFocus);
  if (graphFocus && !focused) throw evidenceError('ARTIFACT_NOT_FOUND', 'Graph node was not found');
  const candidates = graphView === 'links' ? graph.links : graphView === 'nodes' ? graph.nodes
    : graphView === 'counterevidence' ? graph.counterevidence : graph.overlapSummaries;
  const visible = graphFocus ? candidates.filter(row => row.id === focused.id || row.fromRef === focused.id ||
    row.toRef === focused.id || row.nodeRef === focused.id ||
    row.evidenceRefs?.some(item => item.observationId === focused.evidenceRef.observationId)) : candidates;
  const counts = { nodes: graph.nodes.length, links: graph.links.length, checkedPairs: graph.checkedPairs, limited: graph.limited };
  const header = { graphHash: graph.graphHash, graphInput: graph.input, graphSummary: counts, limitations: graph.limitations,
    view: graphView, totalKnown: !graph.limited && visible.length <= topK };
  const coverage = [...evidence.coverage].sort((a, b) => codepointCompare(semanticHash(a), semanticHash(b)))
    .map(({ sourceId, adapterVersion, status, scope, observedCount, droppedCount, pendingCount }) =>
      ({ sourceId, adapterVersion, status, scope, observedCount, droppedCount, pendingCount }));
  const verified = graph.links.length || graph.counterevidence.some(row => row.reason === 'DISJOINT');
  const incomplete = graph.limited || [...graph.links, ...graph.counterevidence].some(row =>
    row.coverageRefs?.some(ref => ref.status === 'partial'));
  return pageEvidenceRows({
    queryId: 'evidence.graph', sourceVersion: graphVersion, coverage,
    coverageStatus: incomplete ? 'partial' : verified ? 'complete' : 'unavailable', header,
    rows: visible.slice(0, topK), scope: semanticHash([graph.graphHash, graphView, graphFocus, topK]), cursor, limit,
  });
}
