import { randomUUID } from 'node:crypto';
import { DebuggerError } from './errors.mjs';
import { startFrameProbe } from './frame-collector.mjs';

const MAX_DOCUMENTS = 4;
const MAX_BINDING_BYTES = 320 * 1024;
const CDP_TIMEOUT = 2000;
const DOCUMENT_KEY = '__agenticDebuggerDocumentId';

// Executed in the same private world on every lookup, with a new global on reload.
function identity(key) {
  if (!globalThis[key]) {
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    const token = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
    globalThis[key] = `document-${token}`;
  }
  return globalThis[key];
}

// Runs from a fixed server-owned script in an isolated top-level world on document creation.
function installObservers({ documentKey, captureKey, token, binding, extended, budget, frames }, getDocumentId, startFrames) {
  if (globalThis !== globalThis.top || globalThis[captureKey]) return;
  const documentId = getDocumentId(documentKey);
  const startName = `agentic-debugger-${token}-start`;
  const endName = `agentic-debugger-${token}-end`;
  const start = performance.mark(startName).startTime;
  const timeOrigin = performance.timeOrigin;
  const entries = {};
  const dropped = {};
  const observers = [];
  const checkpointed = new Set();
  const signal = typeof globalThis[binding] === 'function' ? globalThis[binding] : () => {};
  const sources = ['event', 'longtask', ...(extended ? ['long-animation-frame'] : [])];
  for (const type of sources) {
    if (!PerformanceObserver.supportedEntryTypes.includes(type)) continue;
    const rows = entries[type] = [];
    dropped[type] = 0;
    const collect = records => {
      for (const entry of records) {
        if (rows.length >= budget) { dropped[type]++; continue; }
        const row = { start: entry.startTime, duration: entry.duration };
        if (type === 'event') {
          Object.assign(row, { name: entry.name, processingStart: entry.processingStart,
            processingEnd: entry.processingEnd, interactionId: entry.interactionId });
        }
        if (type === 'long-animation-frame') {
          Object.assign(row, { blockingDuration: entry.blockingDuration,
            forcedStyleAndLayoutDuration: entry.scripts.reduce((sum, script) => sum + script.forcedStyleAndLayoutDuration, 0) });
        }
        rows.push(row);
      }
    };
    const observer = new PerformanceObserver(records => {
      collect(records.getEntries());
      if (!rows.length || checkpointed.has(type)) return;
      checkpointed.add(type);
      const state = { start, end: performance.now(), entries: { [type]: rows }, dropped: { [type]: dropped[type] } };
      signal(JSON.stringify({ kind: 'checkpoint', captureKey, documentId, state }));
    });
    observer.observe(type === 'event' ? { type, durationThreshold: 16 } : { type });
    observers.push({ observer, collect });
  }

  function read(end) {
    for (const { observer, collect } of observers) collect(observer.takeRecords());
    return { start, end, entries, dropped };
  }

  const stopFrames = frames ? startFrames(frames) : undefined;

  function finish(reason) {
    if (!globalThis[captureKey]) return null;
    delete globalThis[captureKey];
    globalThis.removeEventListener('pagehide', onHide, true);
    const state = read(performance.mark(endName).startTime);
    if (stopFrames) state.frame = stopFrames(reason);
    for (const { observer } of observers) observer.disconnect();
    performance.clearMarks(startName);
    performance.clearMarks(endName);
    return state;
  }

  function onHide(event) {
    if (!event.isTrusted) return;
    const state = finish(event.persisted ? 'FRAME_BFCACHE_PAGEHIDE' : 'FRAME_DOCUMENT_PAGEHIDE');
    if (state) signal(JSON.stringify({ kind: 'close', captureKey, documentId, state }));
  }

  globalThis[captureKey] = {
    finish, checkpoint: () => read(performance.now()),
    endFrames: () => Boolean(stopFrames?.()),
  };
  globalThis.addEventListener('pagehide', onHide, true);
  signal(JSON.stringify({ kind: 'open', captureKey, documentId, start, timeOrigin, startName, endName }));
}

export async function createDocumentTracker(cdp, audit = (_method, execute) => execute()) {
  const suffix = randomUUID().replaceAll('-', '');
  const worldName = `agentic-debugger-${suffix}`;
  const bindingName = `__agenticDebugger_${suffix}`;
  const contexts = new Map();
  let mainFrameId;
  let navigationEpoch = 0;
  let active;
  const send = (method, params) => audit(method, () => cdp.send(method, params, { timeout: CDP_TIMEOUT }), active?.runId);

  cdp.on('Page.frameNavigated', ({ frame, type }) => {
    if (frame.parentId) return;
    mainFrameId = frame.id;
    navigationEpoch++;
    active?.onDocumentNavigation(type);
  });
  cdp.on('Page.navigatedWithinDocument', ({ frameId }) => {
    if (frameId === mainFrameId) navigationEpoch++;
  });
  cdp.on('Runtime.executionContextCreated', ({ context }) => {
    if (context.name !== worldName) return;
    if (contexts.size >= 32) contexts.delete(contexts.keys().next().value);
    contexts.set(context.id, { frameId: context.auxData?.frameId, id: context.uniqueId });
  });
  cdp.on('Runtime.executionContextDestroyed', ({ executionContextId }) => contexts.delete(executionContextId));
  cdp.on('Runtime.executionContextsCleared', () => contexts.clear());
  cdp.on('Runtime.bindingCalled', ({ name, payload, executionContextId }) => {
    if (!active || name !== bindingName) return;
    const context = contexts.get(executionContextId);
    active.receive(executionContextId, context, payload);
  });

  await send('Page.enable');
  await send('Runtime.addBinding', { name: bindingName, executionContextName: worldName });
  const { frameTree } = await send('Page.getFrameTree');
  mainFrameId ??= frameTree.frame.id;

  async function evaluate(expression) {
    const epoch = navigationEpoch;
    const frameId = mainFrameId;
    const { executionContextId } = await send('Page.createIsolatedWorld', { frameId, worldName });
    const context = contexts.get(executionContextId);
    if (frameId !== mainFrameId || epoch !== navigationEpoch) throw new DebuggerError('STALE_PAGE');
    if (!context?.id || context.frameId !== frameId) throw new DebuggerError('INCOMPATIBLE_BACKEND');
    const response = await send('Runtime.evaluate', { uniqueContextId: context.id, expression, returnByValue: true });
    if (epoch !== navigationEpoch || contexts.get(executionContextId)?.id !== context.id) throw new DebuggerError('STALE_PAGE');
    if (!response.result) throw new DebuggerError('INCOMPATIBLE_BACKEND');
    if (response.exceptionDetails) throw new Error('The managed document world did not complete evaluation');
    return response.result.value;
  }

  async function snapshot() {
    const documentId = await evaluate(`(${identity})(${JSON.stringify(DOCUMENT_KEY)})`);
    return { documentId, navigationEpoch };
  }

  function capture(token, extended, budget, runId, frames) {
    const captureKey = `__agenticCapture_${token}`;
    const settings = { documentKey: DOCUMENT_KEY, captureKey, token, binding: bindingName, extended, budget, frames };
    const install = `(${installObservers})(${JSON.stringify(settings)}, ${identity}, ${startFrameProbe})`;
    const evaluateState = method => evaluate(`({ documentId: (${identity})(${JSON.stringify(DOCUMENT_KEY)}), state: globalThis[${JSON.stringify(captureKey)}]?.${method}() })`);
    const segments = new Map();
    const gaps = new Set();
    let registration;
    let expectedDocuments = 1;

    function saveCheckpoint(known, state) {
      if (!known || !state || state.end < (known.checkpoint?.end ?? 0)) return;
      known.checkpoint = { start: state.start, end: state.end, entries: { ...known.checkpoint?.entries, ...state.entries },
        dropped: { ...known.checkpoint?.dropped, ...state.dropped } };
    }

    const observer = {
      runId,
      onDocumentNavigation(type) {
        if (type === 'BackForwardCacheRestore') {
          gaps.add('Restored document observer coverage could not be established after BFCache activation.');
        } else expectedDocuments++;
      },
      receive(executionContextNumber, context, payload) {
        if (Buffer.byteLength(payload) > MAX_BINDING_BYTES) {
          gaps.add('Document observer flush exceeded its payload budget.');
          return;
        }
        let message;
        try { message = JSON.parse(payload); } catch { return; }
        if (message.captureKey !== captureKey || !/^document-[0-9a-f]{32}$/.test(message.documentId)) return;
        const known = segments.get(message.documentId);
        // Chrome may retire the context before delivering the last binding event. Store the
        // bound document token at open so a late flush cannot be assigned to a replacement.
        if (message.kind === 'close' && known?.executionContextNumber === executionContextNumber &&
            (!context || context.id === known.executionContextId)) {
          known.state ??= message.state;
          return;
        }
        if (message.kind === 'checkpoint' && known?.executionContextId === context?.id && context?.id) {
          saveCheckpoint(known, message.state);
          return;
        }
        if (message.kind !== 'open' || known || !context?.id || context.frameId !== mainFrameId) return;
        if (segments.size >= MAX_DOCUMENTS) {
          gaps.add('Document observer segment limit was reached.');
          return;
        }
        const { documentId, timeOrigin, start, startName, endName } = message;
        segments.set(documentId, { documentId, timeOrigin, start, startName, endName, executionContextNumber,
          executionContextId: context.id });
      },
      async start() {
        active = observer;
        // A failed registration can still have reached Chrome. The caller treats unknown ownership as a closed session.
        const added = await send('Page.addScriptToEvaluateOnNewDocument', { source: install, worldName });
        registration = added.identifier;
        try { await evaluate(install); }
        catch { gaps.add('The initial document observer could not be installed.'); }
      },
      async checkpoint() {
        try {
          const { documentId, state } = await evaluateState('checkpoint');
          saveCheckpoint(segments.get(documentId), state);
        } catch { gaps.add('The navigation step did not deliver a document observer checkpoint.'); }
      },
      async endFrames() {
        try {
          const { documentId, state } = await evaluateState('endFrames');
          if (state && segments.has(documentId)) return true;
        } catch { /* Cleanup will still drain the private observer. */ }
        gaps.add('The workload frame boundary could not be confirmed.');
        return false;
      },
      async stop() {
        let registrationRemoved = true;
        try {
          try {
            if (registration) await send('Page.removeScriptToEvaluateOnNewDocument', { identifier: registration });
          } catch {
            registrationRemoved = false;
            gaps.add('Document observer script removal could not be confirmed.');
          }
          try {
            const { documentId, state } = await evaluateState('finish');
            const segment = segments.get(documentId);
            if (state && segment) segment.state ??= state;
          } catch {
            if (frames) registrationRemoved = false;
            gaps.add('The current document observer could not be drained.');
          }
        } finally { active = undefined; }
        if (segments.size < expectedDocuments) gaps.add('One or more top-level document transitions were not fully observed.');
        return { segments: [...segments.values()], gaps: [...gaps], registrationRemoved };
      },
    };
    return observer;
  }

  return { snapshot, capture, mainFrame: () => mainFrameId, epoch: () => navigationEpoch,
    read: (fn, input) => evaluate(`(${fn})(${JSON.stringify(input)})`) };
}
