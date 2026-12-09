import { createDebugger, measurement } from 'agentic-browser-debugger';

function fromReport(metric, unit) {
  return measurement(metric?.status === 'measured' ? metric.value : undefined, unit,
    metric?.status === 'not-applicable' ? 'not-applicable' : 'unavailable');
}

/** Adapt one settled operation from a consumer-owned report. */
export function importOperationReport(report) {
  if (report.version !== 1 || !['completed', 'failed', 'cancelled'].includes(report.outcome)) {
    throw new Error('Expected a settled operation report v1');
  }
  let at = report.timeline.startedAt;
  const revision = report.revision.status === 'measured' ? report.revision.value.commit : undefined;
  const recorder = createDebugger({ app: 'operation-report', revision, clock: { now: () => at, timeOrigin: report.clock.timeOrigin } });
  const operation = recorder.startOperation(`models.${report.scenario.batch}`);
  operation.measure('models.requested', measurement(report.scenario.count, 'count'));
  operation.measure('input.handlerWait', fromReport(report.input.handlerWaitMs, 'ms'));
  operation.measure('input.toFrame', fromReport(report.input.inputToFrameMs, 'ms'));
  const packets = report.jobs.map(job => job.status === 'measured' ? job.transport : undefined);
  const output = packets.every(packet => packet?.status === 'measured')
    ? packets.reduce((total, packet) => total + packet.value.outputBytes, 0) : undefined;
  operation.measure('worker.output', measurement(output, 'bytes', report.pipeline === 'sync' ? 'not-applicable' : 'unavailable'));
  if (report.longTasks.status === 'measured') {
    for (const task of report.longTasks.value) recorder.recordSignal('browser.longtask', task.start, {
      duration: measurement(task.durationMs, 'ms'),
    });
  }
  at = report.timeline.settledAt;
  operation.finish(report.outcome);
  return { originalOperationId: report.operationId, snapshot: recorder.snapshot() };
}
