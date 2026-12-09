import { measured, normalizedArtifactId, observationId, semanticHash } from './evidence/index.mjs';
import { pageEvidenceRows } from './analysis/query-page.mjs';

export const phaseSource = 'scenario-phases';
export const phaseVersion = '1';
export const phaseClock = 'scenario-monotonic';
export const phaseClockMethod = 'node-performance-now-run-relative';
export const phaseQuery = 'scenario.phases';
export const phaseMedianPattern = /^phase\.([A-Za-z0-9][A-Za-z0-9_-]{0,47})\.duration\.median$/;
export const phaseTiming = Object.freeze({
  step: 'monotonic-step-elapsed',
  phase: 'sum-of-completed-step-elapsed',
  cycle: 'sum-of-workload-phase-durations',
  scenario: 'elapsed-from-first-stage-through-final-assertion',
});

export async function executePhases(scenario, { runStep, runAssertions, beforeStep, signal, outcomes, now = () => performance.now() }) {
  let started;
  const elapsed = () => {
    const time = now();
    started ??= time;
    return time - started;
  };
  const steps = new Map(scenario.steps.map(step => [step.id, step]));
  const windows = outcomes.windows;
  async function window(data, operation, duration) {
    const row = { ...data, startMs: elapsed(), status: 'interrupted' };
    windows.push(row);
    try {
      const passed = await operation();
      row.status = passed ? 'pass' : 'fail';
      return row;
    } finally {
      row.endMs = elapsed();
      if (row.status === 'pass') row.durationMs = duration ? duration() : row.endMs - row.startMs;
    }
  }

  return window({ level: 'scenario' }, async () => {
    let passed = true;
    for (let iteration = 1; iteration <= scenario.repeat && passed; iteration++) {
      let workloadMs = 0;
      const cycle = await window({ level: 'cycle', iteration }, async () => {
        for (const { id: phaseId, kind: phaseKind, stepIds } of scenario.phases) {
          let phaseMs = 0;
          const phase = await window({ level: 'phase', iteration, phaseId, phaseKind }, async () => {
            for (const stepId of stepIds) {
              signal?.throwIfAborted();
              await beforeStep?.(steps.get(stepId));
              signal?.throwIfAborted();
              const step = await window({ level: 'step', iteration, phaseId, phaseKind, stepId }, async () => {
                const result = await runStep(steps.get(stepId));
                outcomes.steps.push({ ...result, iteration });
                return result.status === 'pass';
              });
              if (step.status !== 'pass') return false;
              phaseMs += step.durationMs;
            }
            return true;
          }, () => phaseMs);
          if (phase.status !== 'pass') return false;
          if (phaseKind === 'workload') workloadMs += phase.durationMs;
        }
        return true;
      }, () => workloadMs);
      passed = cycle.status === 'pass';
    }
    await runAssertions(outcomes.assertions);
    signal?.throwIfAborted();
    return passed && outcomes.assertions.every(assertion => assertion.status === 'pass');
  });
}

export function phaseEvidence(runId, scenario, windows) {
  const artifactId = normalizedArtifactId(runId);
  const observations = windows.map(({ startMs, endMs, durationMs, ...data }, index) => ({
    id: observationId(runId, phaseSource, index), kind: 'mark', sourceId: phaseSource,
    context: { clockId: phaseClock }, startMs, endMs, data: { ...data, ordinal: index }, sourceRefs: [{ artifactId }],
    metrics: durationMs === undefined ? {} : { duration: measured(durationMs, 'ms', phaseTiming[data.level]) },
  }));
  const status = !windows.length ? 'unavailable' : windows[0].status === 'pass' ? 'complete' : 'partial';
  const root = windows[0];
  return {
    observations,
    coverage: [{
      sourceId: phaseSource, adapterVersion: phaseVersion, scope: {}, status, droppedCount: 0,
      observedCount: observations.length,
      ...(root && { interval: { clockId: phaseClock, startMs: root.startMs, endMs: root.endMs } }),
      limits: { repeats: scenario.repeat, phaseCount: scenario.phases.length, stepCount: scenario.steps.length,
        scenarioHash: semanticHash(scenario) },
      reasons: status === 'complete' ? [] : ['SCENARIO_WINDOW_INCOMPLETE'],
    }],
    clocks: [{ clockId: phaseClock, method: phaseClockMethod, status: 'verified', nativeUnit: 'ms' }],
  };
}

function durationStats(values) {
  if (!values.length) return { count: 0 };
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  const center = (values.length - 1) / 2;
  const numerator = values.reduce((total, value, index) => total + (index - center) * value, 0);
  const denominator = values.reduce((total, _value, index) => total + (index - center) ** 2, 0);
  return {
    count: values.length,
    medianMs: sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2,
    p95Ms: sorted[Math.ceil(sorted.length * 0.95) - 1],
    maxMs: sorted.at(-1), firstMs: values[0], lastMs: values.at(-1),
    ...(values.length > 1 && { lastMinusFirstMs: values.at(-1) - values[0], slopeMsPerIteration: numerator / denominator }),
  };
}

export function queryPhases(evidence, parameters, { limit = 50, cursor } = {}) {
  const { level = 'step', phaseId, stepId, iteration } = parameters;
  const coverage = evidence.coverage.filter(row => row.sourceId === phaseSource);
  const rows = evidence.observations.filter(({ sourceId, data }) => sourceId === phaseSource &&
    data?.level === level && (phaseId === undefined || data.phaseId === phaseId) &&
    (iteration === undefined || data.iteration === iteration) && (stepId === undefined || data.stepId === stepId))
    .sort((a, b) => a.data.ordinal - b.data.ordinal)
    .map(({ id, data, startMs, endMs, metrics }) => ({
      level: data.level, status: data.status, iteration: data.iteration,
      phaseId: data.phaseId, phaseKind: data.phaseKind, stepId: data.stepId, startMs, endMs, elapsedMs: endMs - startMs, clockId: phaseClock, durationMs: metrics.duration?.value,
      evidenceRef: { artifactId: evidence.artifactId, observationId: id },
    }));
  const samples = rows.filter(row => row.status === 'pass').map(row => row.durationMs);
  // A trend is meaningful for repeated observations of the same unit only.
  const homogeneous = level === 'cycle' || level === 'scenario' ||
    new Set(rows.map(row => level === 'phase' ? row.phaseId : row.stepId)).size <= 1;
  return pageEvidenceRows({
    queryId: phaseQuery, sourceVersion: phaseVersion, coverage, coverageStatus: coverage[0]?.status ?? 'unavailable',
    header: { phaseSummary: homogeneous ? durationStats(samples) : { count: samples.length } },
    rows, limit, cursor, scope: semanticHash([evidence.artifactId, phaseQuery, level, phaseId, stepId, iteration]),
  });
}

export function assessPhaseWindow(manifest, evidence, coverage, metricId, phasePlan) {
  const { interval, limits = {} } = coverage;
  const { repeats, phaseCount, stepCount, scenarioHash } = limits;
  const clock = evidence.clocks.find(item => item.clockId === phaseClock);
  const rows = evidence.observations.filter(item => item.sourceId === phaseSource);
  const validCount = (value, max) => Number.isInteger(value) && value >= 1 && value <= max;
  const matches = (value, expected) => Number.isFinite(value) && Math.abs(value - expected) < 0.000001;
  if (coverage.adapterVersion !== phaseVersion || coverage.droppedCount !== 0 ||
      scenarioHash !== manifest.scenarioHash || !validCount(repeats, 20) ||
      !validCount(phaseCount, 16) || !validCount(stepCount, 64) ||
      rows.length !== coverage.observedCount || rows.length !== 1 + repeats * (1 + phaseCount + stepCount) ||
      clock?.method !== phaseClockMethod || clock.status !== 'verified' || clock.nativeUnit !== 'ms' ||
      interval?.clockId !== phaseClock || !Number.isFinite(interval.startMs) || interval.startMs < 0 ||
      rows.some(row => row.kind !== 'mark' || row.context.clockId !== phaseClock || row.startMs < interval.startMs ||
        row.endMs > interval.endMs || !Number.isFinite(row.startMs) || !Number.isFinite(row.endMs) ||
        row.data?.status !== 'pass' || !Object.hasOwn(phaseTiming, row.data.level) ||
        row.metrics.duration?.status !== 'measured' || row.metrics.duration?.unit !== 'ms' ||
        row.metrics.duration?.method !== phaseTiming[row.data.level])) return undefined;

  const encloses = (parent, child) => child.startMs >= parent.startMs && child.endMs <= parent.endMs;
  const byTime = (left, right) => left.startMs - right.startMs ||
    (left.data.ordinal ?? 0) - (right.data.ordinal ?? 0);
  const nonoverlapping = items => items.every((row, i) => !i || row.startMs >= items[i - 1].endMs);
  const duration = row => row.metrics.duration.value;
  const sum = items => items.reduce((total, row) => total + duration(row), 0);
  const roots = rows.filter(row => row.data.level === 'scenario');
  const root = roots[0];
  const cycles = rows.filter(row => row.data.level === 'cycle').sort((a, b) => a.data.iteration - b.data.iteration);
  if (roots.length !== 1 || root.startMs !== interval.startMs || root.endMs !== interval.endMs ||
      !matches(duration(root), root.endMs - root.startMs) || cycles.length !== repeats || !nonoverlapping(cycles)) return undefined;

  const phaseId = phaseMedianPattern.exec(metricId)?.[1];
  const samples = [];
  let layout = phasePlan && semanticHash(phasePlan.phases.map(phase => [phase.id, phase.kind, phase.stepIds]));
  if (phasePlan && (phasePlan.repeat !== repeats || phasePlan.definitionVersion !== phaseVersion)) return undefined;
  for (const [index, cycle] of cycles.entries()) {
    const iteration = index + 1;
    const phases = rows.filter(row => row.data.level === 'phase' && row.data.iteration === iteration).sort(byTime);
    const steps = rows.filter(row => row.data.level === 'step' && row.data.iteration === iteration).sort(byTime);
    const workload = phases.filter(row => row.data.phaseKind === 'workload');
    if (cycle.data.iteration !== iteration || !encloses(root, cycle) ||
        phases.length !== phaseCount || !nonoverlapping(phases) || !workload.length ||
        steps.length !== stepCount || !nonoverlapping(steps) ||
        new Set(phases.map(row => row.data.phaseId)).size !== phaseCount ||
        new Set(steps.map(row => row.data.stepId)).size !== stepCount ||
        !matches(duration(cycle), sum(workload))) return undefined;

    const currentLayout = [];
    let assigned = 0;
    for (const phase of phases) {
      const group = steps.filter(row => row.data.phaseId === phase.data.phaseId);
      if (!encloses(cycle, phase) || !group.length || !matches(duration(phase), sum(group)) ||
          group.some(step => !encloses(phase, step) || step.data.phaseKind !== phase.data.phaseKind ||
            !matches(duration(step), step.endMs - step.startMs))) return undefined;
      assigned += group.length;
      currentLayout.push([phase.data.phaseId, phase.data.phaseKind, group.map(row => row.data.stepId)]);
    }
    const fingerprint = semanticHash(currentLayout);
    if (assigned !== steps.length || (layout && layout !== fingerprint)) return undefined;
    layout = fingerprint;
    const selected = workload.find(row => row.data.phaseId === phaseId);
    if (selected) samples.push(selected);
  }
  if (!phaseId) return { value: duration(root), refs: [root], sampleCount: 1, interval };
  if (samples.length !== repeats) return undefined;
  const ordered = [...samples].sort((a, b) => duration(a) - duration(b));
  const refs = ordered.slice(Math.floor((repeats - 1) / 2), Math.floor(repeats / 2) + 1);
  return { value: sum(refs) / refs.length, refs, sampleCount: repeats, interval };
}
