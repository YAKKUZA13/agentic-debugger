export type Unit = 'ms' | 'bytes' | 'count' | 'ratio';

export type Measurement =
  | { status: 'measured'; value: number; unit: Unit }
  | { status: 'unavailable' | 'not-applicable'; unit: Unit };

export function measurement(value: number | undefined, unit: Unit,
  missing: 'unavailable' | 'not-applicable' = 'unavailable'): Measurement {
  return value !== undefined && Number.isFinite(value)
    ? { status: 'measured', value, unit } : { status: missing, unit };
}

export type Outcome = 'completed' | 'failed' | 'cancelled';
type Interval<State> = {
  name: string;
  state: State | 'running';
  startedAt: number;
  endedAt: number | null;
  durationMs: number | null;
};
export type Span = Interval<Outcome | 'interrupted'>;
export type Signal = { name: string; at: number; measurements: Record<string, Measurement> };
export type Operation = Interval<Outcome> & {
  id: string;
  spans: Span[];
  measurements: Record<string, Measurement>;
};
export type SourceStatus = 'active' | 'unavailable' | 'stopped';
export type Snapshot = {
  version: 1;
  app: { name: string; revision?: string };
  clock: { unit: 'ms'; timeOrigin: number | null };
  operations: Operation[];
  signals: Signal[];
  sources: Record<string, SourceStatus>;
  dropped: { operations: number; spans: number; measurements: number; signals: number };
};

export interface DebuggerOptions {
  app: string;
  revision?: string;
  maxOperations?: number;
  maxSignals?: number;
  clock?: { now(): number; timeOrigin?: number };
}

export interface OperationHandle {
  readonly id: string | null;
  startSpan(name: string): { end(outcome?: Outcome): void };
  measure(name: string, value: Measurement): void;
  finish(outcome?: Outcome): void;
}

const emptySpan = { end() {} };
const skipped: OperationHandle = { id: null, startSpan: () => emptySpan, measure() {}, finish() {} };
const fieldsPerRecord = 32;

function label(value: string) {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > 120) throw new RangeError('Labels must contain 1–120 characters');
  return value;
}

function limit(value: number, upper: number) {
  if (!Number.isInteger(value) || value < 1 || value > upper) throw new RangeError(`Limit must be an integer from 1 to ${upper}`);
  return value;
}

function interval(name: string, startedAt: number) {
  return { name: label(name), startedAt, state: 'running' as const, endedAt: null, durationMs: null };
}

function close<State>(item: Interval<State>, state: State, at: number) {
  item.state = state;
  item.endedAt = at;
  item.durationMs = at - item.startedAt;
}

function copyMeasurement(value: Measurement): Measurement {
  if (value.status === 'measured') return measurement(value.value, value.unit);
  return measurement(undefined, value.unit, value.status);
}

/** Local, bounded store. Observers and tool adapters are attached separately. */
export function createDebugger(options: DebuggerOptions) {
  const maxOperations = limit(options.maxOperations ?? 24, 128);
  const maxSignals = limit(options.maxSignals ?? 80, 512);
  const app = { name: label(options.app), ...(options.revision === undefined ? {} : { revision: label(options.revision) }) };
  const clock = options.clock ?? performance;
  const timeOrigin = clock.timeOrigin;
  const clockInfo = { unit: 'ms' as const, timeOrigin: timeOrigin !== undefined && Number.isFinite(timeOrigin) ? timeOrigin : null };
  const active = new Map<string, Operation>();
  const finished: Operation[] = [];
  const signals: Signal[] = [];
  const sources = new Map<string, SourceStatus>();
  const dropped = { operations: 0, spans: 0, measurements: 0, signals: 0 };
  const sessionId = globalThis.crypto?.randomUUID?.() ?? Math.random().toString(36).slice(2);
  let sequence = 0;
  let lastTime = -Infinity;

  function now() {
    const at = clock.now();
    if (!Number.isFinite(at) || at < lastTime) throw new RangeError('The debugger clock must be finite and monotonic');
    lastTime = at;
    return at;
  }

  function startOperation(name: string, { signal }: { signal?: AbortSignal } = {}): OperationHandle {
    if (active.size >= maxOperations) {
      dropped.operations++;
      return skipped;
    }
    const id = `${sessionId}/${++sequence}`;
    const operation: Operation = { ...interval(name, now()), id, spans: [], measurements: Object.create(null) };
    active.set(id, operation);
    const abort = () => finish('cancelled');
    if (signal?.aborted) abort();
    else signal?.addEventListener('abort', abort, { once: true });

    function finish(outcome: Outcome = 'completed') {
      if (operation.state !== 'running') return;
      const endedAt = now();
      close(operation, outcome, endedAt);
      for (const span of operation.spans) {
        if (span.state === 'running') close(span, outcome === 'cancelled' ? 'cancelled' : 'interrupted', endedAt);
      }
      active.delete(id);
      signal?.removeEventListener('abort', abort);
      finished.unshift(operation);
      if (finished.length > maxOperations) finished.pop();
    }

    return {
      id, finish,
      startSpan(name) {
        if (operation.state !== 'running') return emptySpan;
        if (operation.spans.length >= fieldsPerRecord) {
          dropped.spans++;
          return emptySpan;
        }
        const span: Span = interval(name, now());
        operation.spans.push(span);
        return { end(outcome = 'completed') {
          if (span.state === 'running') close(span, outcome, now());
        } };
      },
      measure(name, value) {
        if (operation.state !== 'running') return;
        if (!Object.hasOwn(operation.measurements, name) && Object.keys(operation.measurements).length >= fieldsPerRecord) {
          dropped.measurements++;
          return;
        }
        operation.measurements[label(name)] = copyMeasurement(value);
      },
    };
  }

  return {
    startOperation,
    setSource(name: string, status: SourceStatus) {
      if (sources.has(name) || sources.size < fieldsPerRecord) sources.set(label(name), status);
    },
    recordSignal(name: string, at: number, values: Readonly<Record<string, Measurement>> = {}) {
      if (!Number.isFinite(at)) throw new RangeError('Signal time must be finite');
      const entries = Object.entries(values);
      dropped.measurements += Math.max(0, entries.length - fieldsPerRecord);
      const measurements = Object.fromEntries(entries.slice(0, fieldsPerRecord).map(([key, value]) => [label(key), copyMeasurement(value)]));
      signals.unshift({ name: label(name), at, measurements });
      if (signals.length > maxSignals) {
        signals.pop();
        dropped.signals++;
      }
    },
    getOperation(id: string): Operation | null {
      return structuredClone(active.get(id) ?? finished.find(operation => operation.id === id) ?? null);
    },
    snapshot({ operations = maxOperations, signals: signalLimit = maxSignals } = {}): Snapshot {
      const operationLimit = limit(operations, 128);
      const entryLimit = limit(signalLimit, 512);
      return structuredClone({ version: 1, app, clock: clockInfo,
        operations: [...active.values()].reverse().concat(finished).slice(0, operationLimit),
        signals: signals.slice(0, entryLimit), sources: Object.fromEntries(sources), dropped });
    },
  };
}

export type BrowserDebugger = ReturnType<typeof createDebugger>;
