import { measurement, type BrowserDebugger } from './core.js';

export interface BrowserObservationOptions {
  longTasks?: boolean;
  interactions?: boolean;
  resources?: boolean;
}

const attached = new WeakSet<BrowserDebugger>();

/** Record supported Performance Timeline entries on the same clock as the app operations. */
export function observeBrowser(debuggerInstance: BrowserDebugger, options: BrowserObservationOptions = {}) {
  if (attached.has(debuggerInstance)) throw new Error('Browser observers are already attached to this debugger');
  attached.add(debuggerInstance);
  const active: { name: string; observer: PerformanceObserver; collect(entries: PerformanceEntry[]): void }[] = [];
  const clockMatches = debuggerInstance.snapshot({ operations: 1, signals: 1 }).clock.timeOrigin === globalThis.performance?.timeOrigin;

  function observe(type: string, collect: (entries: PerformanceEntry[]) => void, durationThreshold?: number) {
    const name = `browser.${type}`;
    if (!clockMatches || !globalThis.PerformanceObserver?.supportedEntryTypes.includes(type)) {
      debuggerInstance.setSource(name, 'unavailable');
      return;
    }
    const observer = new PerformanceObserver(list => collect(list.getEntries()));
    const settings: PerformanceObserverInit & { durationThreshold?: number } = { type, durationThreshold };
    try { observer.observe(settings); }
    catch {
      observer.disconnect();
      debuggerInstance.setSource(name, 'unavailable');
      return;
    }
    active.push({ name, observer, collect });
    debuggerInstance.setSource(name, 'active');
  }

  if (options.longTasks ?? true) observe('longtask', entries => {
    for (const entry of entries) debuggerInstance.recordSignal('browser.longtask', entry.startTime, {
      duration: measurement(entry.duration, 'ms'),
    });
  });
  if (options.interactions ?? true) observe('event', entries => {
    for (const entry of entries as PerformanceEventTiming[]) debuggerInstance.recordSignal('browser.event', entry.startTime, {
      inputWait: measurement(entry.processingStart - entry.startTime, 'ms'),
      handler: measurement(entry.processingEnd - entry.processingStart, 'ms'),
      duration: measurement(entry.duration, 'ms'),
      interactionId: measurement(entry.interactionId || undefined, 'count'),
    });
  }, 16);
  if (options.resources) observe('resource', entries => {
    for (const entry of entries as PerformanceResourceTiming[]) {
      const sameOrigin = new URL(entry.name, globalThis.location?.href).origin === globalThis.location?.origin;
      debuggerInstance.recordSignal('browser.resource', entry.startTime, {
        duration: measurement(entry.duration, 'ms'),
        transferSize: measurement(sameOrigin ? entry.transferSize : undefined, 'bytes'),
      });
    }
  });

  let disposed = false;
  return {
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const { name, observer, collect } of active) {
        const remaining = observer.takeRecords();
        observer.disconnect();
        collect(remaining);
        debuggerInstance.setSource(name, 'stopped');
      }
      attached.delete(debuggerInstance);
    },
  };
}
