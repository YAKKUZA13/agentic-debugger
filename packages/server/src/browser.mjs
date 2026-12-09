import { watchBuild } from './evidence/build-identity.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { accessSync, constants, readFileSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { get as httpGet } from 'node:http';
import { createRequire } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import puppeteer, { CDPSessionEvent } from 'puppeteer-core';
import { executePhases, phaseEvidence } from './phase-metrics.mjs';
import { normalizeFrameEvidence } from './frame-collector.mjs';
import { createNetworkCollector } from './network-collector.mjs';
import { graphicsInventory, workerInventory } from './graphics-worker.mjs';
import { errorEnvelope } from './errors.mjs';
import { appDiagnostics } from './application-diagnostics.mjs';
import { version } from './version.mjs';
import {
  eventPrecisionMs, eventThresholdMs, longTaskThresholdMs, observerVersion, observerWindow, runtimeWindow,
} from './analysis/metric-registry.mjs';
import { createDocumentTracker } from './documents.mjs';
import { canonicalJson, measured, missing, normalizedArtifactId, observationId } from './evidence/index.mjs';
import { importLegacySnapshot } from './evidence/legacy.mjs';
import { baselineProfile, capturesTrace, createTraceCoordinator, directTraceProfile, isDirectTrace, traceProfiles } from './trace-capture.mjs';
import { allocationError } from './allocation-profile.mjs';
import { collectMainMemory } from './memory-capture.mjs';
import { capturePageImage, documentIdentitySchema, domSnapshot, savePageImage, upstreamPageId } from './page-diagnostics.mjs';
import { scenarioSchema, validateScenarioTargets } from './scenario.mjs';
import { collectScriptIdentities, cpuCaptureProfile, cpuMaxDurationMs, normalizeCpuProfile, startCpuCollector } from './cpu-profile.mjs';

const require = createRequire(import.meta.url);
const ADAPTER_VERSION = '1';
const OBSERVATION_LIMIT = 500;
const TRACE_LIMIT = 128 * 1024 * 1024;
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

function failure(code, message) {
  return Object.assign(new Error(message), { code });
}

export function ownedEnvironment(extra = {}) {
  const allowed = new Set(['path', 'systemroot', 'windir', 'systemdrive', 'comspec', 'pathext',
    'userprofile', 'localappdata', 'appdata', 'home', 'tmp', 'temp', 'tmpdir', 'lang', 'lc_all',
    'display', 'wayland_display', 'xdg_runtime_dir', 'xauthority']);
  const environment = Object.fromEntries(Object.entries(process.env)
    .filter(([name]) => allowed.has(name.toLowerCase())));
  // Chromium and Puppeteer's process cleanup use local Windows system programs.
  if (process.platform === 'win32') {
    const pathKey = Object.keys(environment).find(key => key.toLowerCase() === 'path') ?? 'Path';
    const windows = environment.SystemRoot ?? environment.SYSTEMROOT ?? 'C:\\Windows';
    environment[pathKey] = `${join(windows, 'System32')};${environment[pathKey] ?? ''}`;
  }
  return { ...environment, ...extra };
}

export function findDevTools() {
  try {
    let packageDirectory = dirname(require.resolve('chrome-devtools-mcp'));
    for (let parent = dirname(packageDirectory); parent !== packageDirectory; parent = dirname(packageDirectory)) {
      try {
        const definition = JSON.parse(readFileSync(join(packageDirectory, 'package.json'), 'utf8'));
        if (definition.name === 'chrome-devtools-mcp') {
          const bin = resolve(packageDirectory, definition.bin['chrome-devtools-mcp']);
          if (relative(packageDirectory, bin).split(sep)[0] === '..') return undefined;
          accessSync(bin, constants.R_OK);
          return { bin, version: definition.version };
        }
      } catch { /* Continue to the package root. */ }
      packageDirectory = parent;
    }
  } catch { /* Install the pinned dependency alongside the server. */ }
}

function findChrome(chromePath) {
  const winPaths = [process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)'], process.env.LOCALAPPDATA]
    .filter(Boolean).map(base => join(base, 'Google', 'Chrome', 'Application', 'chrome.exe'));
  const systemPaths = process.platform === 'win32' ? winPaths : process.platform === 'darwin'
    ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', join(homedir(), 'Applications/Google Chrome.app/Contents/MacOS/Google Chrome')]
    : ['/usr/bin/google-chrome-stable', '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'];
  return (chromePath ? [resolve(chromePath)] : systemPaths).find(path => {
    try { accessSync(path, constants.X_OK); return true; } catch { return false; }
  });
}

export function browserBinaryPaths(config = {}) {
  return { chrome: findChrome(config.chromePath) ?? null, devtools: findDevTools()?.bin ?? null };
}

export function browserCapabilities(config = {}) {
  const devtools = findDevTools();
  return {
    chrome: findChrome(config.chromePath)
      ? { status: 'available' }
      : { status: 'missing', reason: 'Install Chrome or set --chrome-path.' },
    devtools: devtools
      ? { status: 'available', version: devtools.version }
      : { status: 'missing', reason: 'Install the pinned Chrome DevTools MCP dependency.' },
    webmcp: config.webmcp
      ? { status: 'experimental', reason: 'Availability requires the opt-in testing API and an eligible tool on the session origin.' }
      : { status: 'disabled', reason: 'Use the experimental WebMCP option to enable read-only application evidence.' },
  };
}

function intendedUrl(input, allowedOrigins) {
  let url;
  try { url = new URL(input); } catch { throw failure('INVALID_ARGUMENT', 'Provide a complete HTTP(S) URL.'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw failure('TARGET_NOT_ALLOWED', 'Only credential-free HTTP(S) application URLs are permitted.');
  }
  if (!(allowedOrigins ? allowedOrigins.has(url.origin) : LOOPBACK.has(url.hostname))) {
    throw failure('TARGET_NOT_ALLOWED', 'The target origin is outside the configured browser policy.');
  }
  return url;
}

const secretHint = /pass(?:word|code)?|auth|token|secret|cookie|credential|credit[-_ ]?card|api[-_ ]?key|one[-_ ]?time|bearer/i;
function safePageUrl(input) {
  try {
    const url = new URL(input);
    if (!['http:', 'https:'].includes(url.protocol)) return undefined;
    const path = url.pathname.split('/').map(segment =>
      secretHint.test(segment) || !/^[\w.~-]{0,40}$/.test(segment) ? '[redacted]' : segment).join('/');
    return `${url.origin}${path}`.slice(0, 256);
  } catch { return undefined; }
}

function generatedLocation(details, origin) {
  const top = details.stackTrace?.callFrames?.[0] ?? details;
  try {
    const url = new URL(top.url);
    const path = url.pathname.slice(1);
    if (url.origin !== origin || !path || path.length > 255 || url.username || url.password || secretHint.test(path) ||
        !path.split('/').every(part => /^[\w.-]{1,60}$/.test(part) && part !== '.' && part !== '..') ||
        !Number.isSafeInteger(top.lineNumber) || top.lineNumber < 0 || !Number.isSafeInteger(top.columnNumber) || top.columnNumber < 0) return {};
    return { generatedPath: path, generatedLine: top.lineNumber + 1, generatedColumn: top.columnNumber };
  } catch { return {}; }
}

// Every browser-evaluated function is static and accepts only data from the validated scenario.
function locate({ css, testId, role, name }) {
  if (css) {
    const matches = document.querySelectorAll(css);
    return { count: matches.length, matches: Array.from({ length: Math.min(2, matches.length) }, (_, index) => matches[index]) };
  }
  const implicit = { button: 'button,input[type=button],input[type=submit]', link: 'a[href]',
    textbox: 'textarea,input:not([type]),input[type=text],input[type=search]', checkbox: 'input[type=checkbox]',
    radio: 'input[type=radio]', combobox: 'select', heading: 'h1,h2,h3,h4,h5,h6' };
  const selector = Object.hasOwn(implicit, role) ? implicit[role] : undefined;
  const found = { count: 0, matches: [] };
  for (const element of document.querySelectorAll(testId ? '[data-testid]' : `${selector ?? '[role]'},[role]`)) {
    const explicit = element.getAttribute('role');
    if (testId ? element.getAttribute('data-testid') !== testId : explicit ? explicit !== role : !selector || !element.matches(selector)) continue;
    if (name !== undefined && (element.getAttribute('aria-label') ?? element.labels?.[0]?.textContent ?? element.textContent ?? '').trim() !== name) continue;
    found.count++;
    if (found.matches.length < 2) found.matches.push(element);
  }
  return found;
}

export async function getWebMcpDiagnostics(origin) {
  const context = document.modelContext;
  if (location.origin !== origin || typeof context?.getTools !== 'function' || typeof context?.executeTool !== 'function') {
    return { status: 'source-unavailable' };
  }
  const tools = await context.getTools();
  if (!Array.isArray(tools) || tools.length > 128) return { status: 'source-unavailable' };
  function oneTool(name) {
    if (location.origin !== origin) return undefined;
    const matches = tools.filter(tool => tool.name === name && (tool.source ?? tool.window) === window &&
      tool.origin === origin);
    if (matches.length !== 1) return undefined;
    const tool = matches[0];
    const hints = tool.annotations;
    if (hints?.readOnlyHint !== true || hints.readOnly === false || hints.autosubmit ||
        hints.consequential === true || hints.consequentialHint === true || hints.destructiveHint === true) return undefined;
    return tool;
  }
  const snapshot = oneTool('debug_get_snapshot');
  if (!snapshot) return { status: 'tool-unavailable' };
  const result = await context.executeTool(snapshot, { operations: 8, signals: 32 }, { signal: AbortSignal.timeout(1000) });
  if (typeof result !== 'string' || result.length > 32768) return { status: 'invalid-output' };
  const latest = JSON.parse(result)?.operations?.[0];
  let operation;
  const detail = oneTool('debug_get_operation');
  if (detail && typeof latest?.id === 'string' && /^[a-zA-Z0-9._:/-]{1,120}$/.test(latest.id)) {
    const raw = await context.executeTool(detail, { id: latest.id }, { signal: AbortSignal.timeout(1000) });
    if (typeof raw === 'string' && raw.length <= 32768) operation = raw;
  }
  return { status: 'available', snapshot: result, operation };
}

async function readWebMcp(page, origin, runId, signal) {
  const sourceId = 'webmcp-snapshot';
  function unavailable(reason) {
    return { observations: [], clocks: [], coverage: [coverageEntry(sourceId, [], { missingReason: reason })] };
  }
  if (signal?.aborted) return unavailable('The WebMCP read was cancelled.');
  try {
    const result = await abortable(page.mainFrame().isolatedRealm().evaluate(getWebMcpDiagnostics, origin), limitedSignal(signal, 2500));
    if (result.status !== 'available') return unavailable({
      'source-unavailable': 'The Chrome WebMCP testing API is unavailable on the session origin.',
      'tool-unavailable': 'The session origin did not expose a unique allowlisted read-only WebMCP tool.',
      'invalid-output': 'The WebMCP output exceeded the byte budget or used an unsupported format.',
    }[result.status] ?? 'The WebMCP diagnostic source was unavailable.');
    if (Buffer.byteLength(result.snapshot) > 32768 || result.operation && Buffer.byteLength(result.operation) > 32768) {
      return unavailable('The WebMCP output exceeded the 32 KiB byte budget.');
    }
    const snapshot = JSON.parse(result.snapshot);
    const imported = importLegacySnapshot(runId, snapshot, { sourceId });
    if (snapshot.operations.length) {
      imported.coverage[0].reasons.push(result.operation &&
        canonicalJson(JSON.parse(result.operation)) === canonicalJson(snapshot.operations[0])
        ? 'The allowlisted operation response matched its snapshot record.'
        : 'An independent matching operation response was unavailable.');
    }
    return imported;
  } catch { return unavailable('The WebMCP operation timed out or its output did not match the legacy snapshot schema.'); }
}

function abortError(signal) {
  return failure(signal?.reason?.name === 'TimeoutError' ? 'TIMEOUT' : 'CANCELLED',
    signal?.reason?.name === 'TimeoutError' ? 'The browser operation exceeded its deadline.' : 'The browser operation was cancelled.');
}

function abortable(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) { void promise.catch(() => {}); return Promise.reject(abortError(signal)); }
  return new Promise((complete, fail) => {
    const cancelled = () => fail(abortError(signal));
    signal.addEventListener('abort', cancelled, { once: true });
    promise.then(complete, fail).finally(() => signal.removeEventListener('abort', cancelled));
  });
}

function limitedSignal(signal, timeoutMs) {
  const deadline = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, deadline]) : deadline;
}

function coverageEntry(sourceId, observations, { scope = {}, dropped = 0, missingReason, limits = {} } = {}) {
  return {
    sourceId, adapterVersion: ADAPTER_VERSION,
    status: missingReason ? 'unavailable' : dropped ? 'partial' : 'complete',
    scope, observedCount: observations.filter(item => item.sourceId === sourceId).length, droppedCount: dropped,
    reasons: missingReason ? [missingReason] : dropped ? ['Observation limit was reached.'] : [], limits,
  };
}

function browserObservation(runId, sourceId, kind, key, context, metrics, interval, data, label) {
  return {
    id: observationId(runId, sourceId, key), kind, sourceId, context, metrics,
    sourceRefs: [{ artifactId: normalizedArtifactId(runId) }],
    ...interval, ...(data ? { data } : {}), ...(label ? { label } : {}),
  };
}

function entriesAsEvidence(runId, context, state, sources, checkpointOnly, windowComplete) {
  const observations = [];
  const coverage = [];
  for (const [type, sourceId] of [['event', 'event-timing'], ['longtask', 'long-task'], ['long-animation-frame', 'browser-loaf']]) {
    if (!sources.includes(sourceId)) continue;
    const entries = state?.entries[type];
    const limits = { maxEntries: OBSERVATION_LIMIT };
    if (type === 'event') Object.assign(limits, { thresholdMs: eventThresholdMs, precisionMs: eventPrecisionMs });
    if (type === 'longtask') limits.thresholdMs = longTaskThresholdMs;
    let rejected = 0;
    for (const [index, item] of (entries ?? []).entries()) {
      const { start, duration } = item;
      if (!Number.isFinite(start) || !Number.isFinite(duration) || start < state.start || start >= state.end || duration < 0) {
        rejected++;
        continue;
      }
      const startMs = start - state.start;
      const interval = { startMs, endMs: startMs + duration };
      const key = `${context.documentId}:${index}`;
      if (type === 'event') {
        const input = item.processingStart - start;
        const processing = item.processingEnd - item.processingStart;
        if (!Number.isFinite(input) || !Number.isFinite(processing) || input < 0 || processing < 0) {
          rejected++;
          continue;
        }
        const remainder = duration - input - processing;
        const metrics = { duration: measured(duration, 'ms', 'event-timing-rounded'),
          inputDelay: measured(input, 'ms', 'event-timing-processingStart-minus-startTime'),
          processing: measured(processing, 'ms', 'event-timing-processingEnd-minus-processingStart'),
          presentationDelayEstimate: remainder >= -4 ? measured(Math.max(remainder, 0), 'ms', 'event-timing-rounded-remainder') :
            missing('ms', 'Rounded Event Timing duration is inconsistent with processing boundaries.') };
        const data = { interactionId: item.interactionId || 0, precisionMs: 8, ...(remainder < 0 && remainder >= -4 ? { clamped: true } : {}) };
        observations.push(browserObservation(runId, sourceId, 'interaction', key, context, metrics, interval, data,
          /^(?:click|pointerdown|pointerup|mousedown|mouseup|keydown|keyup|input|beforeinput|touchstart|touchend)$/.test(item.name) ? item.name : undefined));
      } else if (type === 'longtask') {
        observations.push(browserObservation(runId, sourceId, 'task', key, context,
          { duration: measured(duration, 'ms', 'performance-observer-longtask') }, interval, { mainThread: true }));
      } else {
        const metrics = { duration: measured(duration, 'ms', 'long-animation-frame') };
        if (Number.isFinite(item.blockingDuration)) metrics.blockingDuration = measured(item.blockingDuration, 'ms', 'long-animation-frame');
        if (Number.isFinite(item.forcedStyleAndLayoutDuration)) {
          metrics.forcedStyleAndLayout = measured(item.forcedStyleAndLayoutDuration, 'ms', 'long-animation-frame-script-attribution');
          if (item.forcedStyleAndLayoutDuration > 0) observations.push(browserObservation(runId, sourceId, 'layout', `${key}:forced`, context,
            { duration: metrics.forcedStyleAndLayout }, undefined, { forcedLayout: true, mainThread: true }));
        }
        observations.push(browserObservation(runId, sourceId, 'frame', key, context, metrics, interval));
      }
    }
    const row = coverageEntry(sourceId, observations, { scope: { documentId: context.documentId, targetId: context.targetId },
      dropped: (state?.dropped?.[type] ?? 0) + rejected, limits, missingReason: !entries ? 'Document observer did not deliver this source.' : undefined });
    if (entries && !checkpointOnly && windowComplete &&
        Number.isSafeInteger(state.dropped?.[type]) && state.dropped[type] >= 0 &&
        Number.isFinite(state.start) && Number.isFinite(state.end) && state.end > state.start) {
      row.adapterVersion = observerVersion;
      row.interval = { clockId: context.clockId, startMs: 0, endMs: state.end - state.start };
      limits.windowDefinition = observerWindow;
    }
    if (entries && checkpointOnly) {
      row.status = 'partial';
      row.reasons.push('Only an earlier checkpoint was observed; final document drain was unavailable.');
      delete row.droppedCount;
    }
    coverage.push(row);
  }
  return { observations, coverage };
}

function documentEvidence(runId, targetId, { segments, gaps }, sources, windowComplete) {
  const observations = [];
  const coverage = [];
  const clocks = [];
  const clockMarkers = [];
  for (const { documentId, state, checkpoint, timeOrigin, start, startName, endName } of segments) {
    const clockId = documentId;
    const evidence = entriesAsEvidence(runId, { clockId, documentId, targetId }, state ?? checkpoint, sources, Boolean(!state && checkpoint), windowComplete && segments.length === 1 && gaps.length === 0);
    observations.push(...evidence.observations);
    coverage.push(...evidence.coverage);
    clocks.push({ clockId, nativeUnit: 'ms', status: 'unverified', method: 'document-performance-now',
      timeOrigin, captureStartNative: start });
    if (state) clockMarkers.push({ clockId, name: startName, endName, captureStartNative: state.start,
      captureEndNative: state.end, documentId, targetId });
  }
  if (!segments.length || gaps.length) {
    for (const sourceId of sources) coverage.push(coverageEntry(sourceId, [], { scope: { targetId },
      missingReason: gaps[0] ?? 'No top-level document observer was installed.' }));
  }
  // Evidence v1 has a single marker-pair importer. Preserve browser observations for each document.
  return { observations, coverage, clocks, clockMarkers: !gaps.length && segments.length === 1 ? clockMarkers : [] };
}

const REQUIRED_TOOLS = {
  list_pages: {},
  performance_start_trace: { pageId: 'number', reload: 'boolean', autoStop: 'boolean' },
  performance_stop_trace: { pageId: 'number', filePath: 'string' },
};

function captureToolSchemas(tools) {
  return Object.entries(REQUIRED_TOOLS).map(([name, parameters]) => {
    const definition = tools.find(tool => tool.name === name)?.inputSchema;
    if (!definition || !Object.entries(parameters).every(([key, type]) => definition.properties?.[key]?.type === type)) {
      throw failure('INCOMPATIBLE_BACKEND', `The DevTools MCP schema for ${name} is incompatible.`);
    }
    if ((definition.required ?? []).some(key => !(key in parameters))) {
      throw failure('INCOMPATIBLE_BACKEND', `The DevTools MCP schema for ${name} requires unsupported parameters.`);
    }
    return { name, definition };
  });
}

export function assertDevToolsResult(name, output) {
  // DevTools MCP 1.14.0 reports these trace lifecycle errors as successful text responses.
  const textBlocks = output.content?.filter(item => item.type === 'text') ?? [];
  const text = textBlocks.length === 1 ? textBlocks[0].text : '';
  const alreadyRunning = name === 'performance_start_trace' && text.startsWith('Error: a performance trace is already running.');
  const stopFailed = name === 'performance_stop_trace' &&
    (text.startsWith('Error: no active performance trace recording to stop.') ||
     text.startsWith('Error: the active performance trace is running'));
  if (output.isError || alreadyRunning || stopFailed) {
    throw failure('CAPTURE_FAILED', 'The DevTools MCP ' + name + ' operation failed.');
  }
}

/** Owns exactly one browser and one diagnostic page for the lifetime of the returned session. */
export async function connectBrowser(config, input, signal, audit, buildPin, sessionId) {
  const configuredOrigins = new Set(config.allowOrigins ?? []);
  let url;
  try { url = intendedUrl(input); } catch (error) {
    if (error.code !== 'TARGET_NOT_ALLOWED') throw error;
    url = intendedUrl(input, configuredOrigins);
  }
  const allowedOrigins = new Set([url.origin, ...configuredOrigins]);
  let buildMonitor;
  const chrome = findChrome(config.chromePath);
  const devtools = findDevTools();
  if (!chrome || !devtools) throw failure('DEPENDENCY_MISSING', !chrome ? 'Chrome was not found. Set --chrome-path.' : 'The DevTools MCP dependency is missing.');
  const root = resolve(config.storeDir ?? tmpdir());
  await mkdir(root, { recursive: true, mode: 0o700 });
  const profile = await mkdtemp(join(root, 'owned-chrome-'));
  const configurationFile = join(profile, 'upstream.json');
  let browser, client, transport, page, cdp, application;
  let closed = false;
  let closePromise;
  let blockedNavigation = false;
  let documents;
  let disconnected = false;
  let pageErrors = 0;
  const errorLocations = new Map();
  let targetId;
  let pageId;
  let runningMutation;
  let browserCdpSession;
  function browserSession() {
    return browserCdpSession ??= browser.target().createCDPSession().catch(error => {
      browserCdpSession = undefined;
      throw error;
    });
  }
  const traces = createTraceCoordinator({ root, session: browserSession });
  const headless = config.headless ?? true;
  async function close() {
    if (closePromise) return closePromise;
    closed = true;
    application?.close();
    closePromise = (async () => {
      try { await client?.close(); } finally {
        try { await browser?.close(); } finally {
          await rm(profile, { recursive: true, force: true, maxRetries: 3 });
        }
      }
    })();
    return closePromise;
  }

  async function upstream(backend, name, args, fn, refs, validate) {
    if (audit) return audit.measureUpstream(backend, name, args, fn, refs, validate);
    const value = await fn();
    validate?.(value);
    return value;
  }

  async function callTool(name, args, callSignal, timeout = 10000, runId) {
    return upstream('devtools-mcp', name, args, async () => {
      if (!client || closed || disconnected) throw failure('BROWSER_DISCONNECTED', 'The owned browser backend disconnected.');
      if (callSignal?.aborted) throw abortError(callSignal);
      try {
        return await client.callTool({ name, arguments: args }, { signal: callSignal, timeout });
      } catch (error) {
        if (callSignal?.aborted) throw abortError(callSignal);
        if (disconnected) throw failure('BROWSER_DISCONNECTED', 'The owned DevTools MCP backend disconnected.');
        if (error.code === 'CAPTURE_FAILED') throw error;
        throw failure('CAPTURE_FAILED', 'The DevTools MCP ' + name + ' operation did not complete.');
      }
    }, { runId }, output => assertDevToolsResult(name, output));
  }

  function checkTarget() {
    if (!page || page.isClosed() || disconnected || closed) throw failure('BROWSER_DISCONNECTED', 'The diagnostic page is closed.');
    if (blockedNavigation) throw failure('TARGET_NOT_ALLOWED', 'Chrome blocked a navigation outside the session origin policy.');
    intendedUrl(page.url(), allowedOrigins);
  }

  async function navigate(requested, timeout, actionSignal) {
    if (actionSignal?.aborted) throw abortError(actionSignal);
    blockedNavigation = false;
    const next = intendedUrl(requested, allowedOrigins);
    try {
      await mutate(() => page.goto(next.href, { waitUntil: buildMonitor ? 'load' : 'domcontentloaded', timeout }), actionSignal);
      checkTarget();
    } catch (error) {
      if (blockedNavigation) checkTarget();
      if (actionSignal?.aborted) throw abortError(actionSignal);
      if (error.code) throw error;
      throw failure(error.name === 'TimeoutError' ? 'TIMEOUT' : 'CAPTURE_FAILED', 'The application navigation failed.');
    }
  }

  async function mutate(action, signal) {
    if (signal?.aborted) throw abortError(signal);
    const operation = Promise.resolve().then(() => {
      if (signal?.aborted) throw abortError(signal);
      return action();
    });
    runningMutation = operation;
    const clear = () => { if (runningMutation === operation) runningMutation = undefined; };
    void operation.then(clear, clear);
    return abortable(operation, signal);
  }

  async function resolveLocator(locator) {
    try {
      const list = await page.mainFrame().isolatedRealm().evaluateHandle(locate, locator);
      try {
        const [countHandle, matches] = await Promise.all([list.getProperty('count'), list.getProperty('matches')]);
        try {
          const [count, properties] = await Promise.all([countHandle.jsonValue(), matches.getProperties()]);
          const elements = [...properties.values()].flatMap(handle => handle.asElement() ?? []);
          await Promise.all([...properties.values()].filter(handle => !handle.asElement()).map(handle => handle.dispose()));
          return { count, elements };
        } finally { await Promise.allSettled([countHandle.dispose(), matches.dispose()]); }
      } finally { await list.dispose(); }
    } catch (error) {
      if (page.isClosed()) throw failure('BROWSER_DISCONNECTED', 'The diagnostic page is closed.');
      if (/SyntaxError|valid selector/.test(String(error.message))) throw failure('INVALID_ARGUMENT', 'The CSS locator is invalid.');
      throw failure('STALE_PAGE', 'The document changed while resolving the locator.');
    }
  }

  async function oneElement(locator, signal, action) {
    const { count, elements } = await resolveLocator(locator);
    try {
      if (signal?.aborted) throw abortError(signal);
      if (count !== 1) throw failure('INVALID_ARGUMENT', `The locator matched ${count} elements; one is required.`);
      return await action(elements[0]);
    } finally { await Promise.allSettled(elements.map(handle => handle.dispose())); }
  }

  async function conditionPasses(condition, initialPageErrors) {
    checkTarget();
    if (condition.kind === 'noPageErrors') return pageErrors === initialPageErrors;
    if (condition.kind === 'urlPath') return new URL(page.url()).pathname === condition.path;
    if (condition.kind === 'textVisible') {
      return page.mainFrame().isolatedRealm().evaluate(text => {
        const tree = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
        let count = 0;
        for (let node; count++ < 20000 && (node = tree.nextNode());) {
          const element = node.parentElement;
          if (node.textContent.includes(text) && element && element.getClientRects().length &&
              getComputedStyle(element).visibility === 'visible') return true;
        }
        return false;
      }, condition.text);
    }
    if (condition.kind === 'elementCount' || condition.kind === 'visible') {
      const { count, elements } = await resolveLocator(condition.locator);
      try {
        if (condition.kind === 'elementCount') return count === condition.count;
        if (count > 1) throw failure('INVALID_ARGUMENT', 'The visibility locator is ambiguous.');
        return count === 1 && await elements[0].isVisible();
      } finally { await Promise.allSettled(elements.map(handle => handle.dispose())); }
    }
    throw failure('INVALID_ARGUMENT', 'Unknown scenario condition.');
  }

  async function perform(step, initialPageErrors, actionSignal) {
    const timeout = step.timeoutMs ?? 5000;
    const deadline = limitedSignal(actionSignal, timeout);
    if (deadline.aborted) throw abortError(deadline);
    checkTarget();
    switch (step.action) {
      case 'navigate': await navigate(step.url, timeout, deadline); break;
      case 'reload': await navigate(page.url(), timeout, deadline); break;
      case 'waitFor':
        while (!await abortable(conditionPasses(step.condition, initialPageErrors), deadline)) {
          await abortable(delay(40, undefined, { signal: deadline }), deadline);
        }
        break;
      case 'click':
        await abortable(oneElement(step.locator, deadline, element => mutate(() => element.click(), deadline)), deadline);
        break;
      case 'fill':
        await abortable(oneElement(step.locator, deadline, async element => {
          const allowed = await element.evaluate(field => {
            const metadata = [field.type, field.name, field.id, field.autocomplete].filter(Boolean).join(' ');
            return (field instanceof HTMLInputElement && /^(text|search|email|tel|url|number)$/.test(field.type) ||
              field instanceof HTMLTextAreaElement) && !field.disabled && !field.readOnly &&
              !/pass(?:word|code)?|auth|token|secret|cookie|credential|credit[-_ ]?card|api[-_ ]?key|one[-_ ]?time|bearer/i.test(metadata);
          });
          if (!allowed) throw failure('INVALID_ARGUMENT', 'The selected field does not accept a captured scenario value.');
          await mutate(() => element.focus(), deadline);
          const modifier = process.platform === 'darwin' ? 'Meta' : 'Control';
          await mutate(() => page.keyboard.down(modifier), deadline);
          try { await mutate(() => page.keyboard.press('a'), deadline); }
          finally { await mutate(() => page.keyboard.up(modifier)); }
          await mutate(() => page.keyboard.press('Backspace'), deadline);
          if (step.value) await mutate(() => page.keyboard.sendCharacter(step.value), deadline);
        }), deadline);
        break;
      case 'pressKey':
        if (step.locator) await abortable(oneElement(step.locator, deadline, element => mutate(() => element.focus(), deadline)), deadline);
        {
          const parts = step.key.split('+');
          const key = parts.pop();
          if (!key || parts.length > 4 || new Set(parts).size !== parts.length ||
              parts.some(modifier => !['Alt', 'Control', 'Meta', 'Shift'].includes(modifier))) {
            throw failure('INVALID_ARGUMENT', 'The keyboard combination is invalid.');
          }
          const held = [];
          try {
            for (const modifier of parts) {
              held.push(modifier);
              await mutate(() => page.keyboard.down(modifier), deadline);
            }
            await mutate(() => page.keyboard.press(key), deadline);
          } finally {
            for (const modifier of held.reverse()) await mutate(() => page.keyboard.up(modifier));
          }
        }
        break;
      default: throw failure('INVALID_ARGUMENT', 'Unknown scenario action.');
    }
    checkTarget();
  }

  async function outcome(item, action, signal) {
    if (signal?.aborted) throw abortError(signal);
    const start = performance.now();
    try {
      const pass = await action();
      return { id: item.id, status: pass === false ? 'fail' : 'pass', durationMs: performance.now() - start,
        ...(pass === false ? { reason: 'The condition was not satisfied.' } : {}) };
    } catch (error) {
      if (signal?.aborted) throw abortError(signal);
      if (['TIMEOUT', 'BROWSER_DISCONNECTED', 'TARGET_NOT_ALLOWED'].includes(error.code)) throw error;
      return { id: item.id, status: 'fail', durationMs: performance.now() - start,
        reason: ['INVALID_ARGUMENT', 'STALE_PAGE', 'CAPTURE_FAILED'].includes(error.code) ? error.message : 'The browser step failed.' };
    }
  }

  async function runAssertion(assertion, initialPageErrors, signal) {
    if (assertion.kind !== 'appMeasurement') {
      return outcome(assertion, () => abortable(conditionPasses(assertion, initialPageErrors), signal), signal);
    }
    const start = performance.now();
    const base = { id: assertion.id, kind: assertion.kind };
    try {
      const result = await application.assertMeasurement(sessionId, assertion, signal);
      return { ...base, ...result, durationMs: performance.now() - start };
    } catch (error) {
      if (signal.aborted) throw abortError(signal);
      return { ...base, status: 'inconclusive', durationMs: performance.now() - start, reason: errorEnvelope(error).code };
    }
  }

  async function execute(scenario, actionSignal, initialPageErrors, documentCapture, outcomes = { steps: [], assertions: [], windows: [] }) {
    const { steps, assertions } = outcomes;
    const checkpoint = async step => {
      if (step.action === 'reload' || step.action === 'navigate') await documentCapture?.checkpoint();
    };
    const runStep = step => outcome(step, () => perform(step, initialPageErrors, actionSignal), actionSignal);
    const runAssertions = async () => {
      for (const assertion of scenario.assertions) {
        assertions.push(await runAssertion(assertion, initialPageErrors, actionSignal));
      }
    };
    if (scenario.schemaVersion === 2) {
      await executePhases(scenario, { runStep, runAssertions, beforeStep: checkpoint, signal: actionSignal, outcomes });
    } else {
      for (const step of scenario.steps) {
        const status = await outcome(step, async () => {
          await checkpoint(step);
          return perform(step, initialPageErrors, actionSignal);
        }, actionSignal);
        steps.push(status);
        if (status.status === 'fail') break;
      }
      await runAssertions();
    }
    return { steps, assertions };
  }

  async function reset(scenario, runSignal) {
    const deadline = limitedSignal(runSignal, 15000);
    try {
      await mutate(() => page.setViewport(scenario.viewport), deadline);
      await mutate(() => page.setCacheEnabled(scenario.reset.cache !== 'cold'), deadline);
      buildMonitor?.reset();
      await navigate(scenario.startUrl, 12000, deadline);
      buildMonitor?.assertCurrent();
    } catch (error) {
      if (runningMutation) await close().catch(() => {});
      throw error;
    }
  }

  async function networkTick(runId, signal) {
    try {
      const result = await abortable(upstream('cdp', 'Performance.getMetrics', {},
        () => cdp.send('Performance.getMetrics'), { runId }), limitedSignal(signal, 500));
      return result.metrics.find(metric => metric.name === 'Timestamp')?.value;
    } catch { return undefined; }
  }

  async function preflight(scenario, readinessStep, signal) {
    await reset(scenario, signal);
    await perform(readinessStep, pageErrors, signal);
    buildMonitor?.assertCurrent();
    return documents.snapshot();
  }

  async function prepareScenario(scenario, runSignal, onWarmup) {
    for (let run = 0; run < scenario.measurement.warmupRuns; run++) {
      onWarmup?.();
      const initialPageErrors = pageErrors;
      await reset(scenario, runSignal);
      const result = await execute(scenario, limitedSignal(runSignal, scenario.measurement.maxCaptureMs), initialPageErrors);
      if ([...result.steps, ...result.assertions].some(result => result.status !== 'pass')) {
        throw failure('CAPTURE_FAILED', 'A scenario warmup did not meet its functional checks.');
      }
    }
    const initialPageErrors = pageErrors;
    await reset(scenario, runSignal);
    return initialPageErrors;
  }

  // Used by the local paired research runner on its own controlled fixtures only.
  async function runReference(input, runSignal) {
    const scenario = scenarioSchema.parse(input);
    validateScenarioTargets(scenario, page.url(), config.allowOrigins);
    const initialPageErrors = await prepareScenario(scenario, runSignal);
    const captureSignal = limitedSignal(runSignal, scenario.measurement.maxCaptureMs);
    try {
      const outcomes = await execute(scenario, captureSignal, initialPageErrors);
      await abortable(delay(scenario.measurement.settleMs, undefined, { signal: captureSignal }), captureSignal);
      return outcomes;
    } catch (error) {
      if (runningMutation) await close().catch(() => {});
      throw error;
    }
  }

  async function checkCollectedSampling(signal) {
    // The browser's own protocol descriptor advertises experimental command parameters.
    const endpoint = new URL(browser.wsEndpoint());
    if (endpoint.protocol !== 'ws:' || endpoint.hostname !== '127.0.0.1' || !endpoint.port) {
      throw failure('INCOMPATIBLE_BACKEND');
    }
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(2000)]);
    let parameters;
    try {
      const response = await new Promise((resolve, reject) => {
        httpGet({ hostname: '127.0.0.1', port: endpoint.port, path: '/json/protocol', agent: false, signal: deadline },
          resolve).once('error', reject);
      });
      if (response.statusCode !== 200) {
        response.destroy();
        throw new Error();
      }
      const chunks = [];
      let bytes = 0;
      for await (const chunk of response) {
        bytes += chunk.length;
        if (bytes > 4 * 1024 * 1024) throw new Error();
        chunks.push(chunk);
      }
      parameters = JSON.parse(Buffer.concat(chunks).toString('utf8')).domains
        .find(domain => domain.domain === 'HeapProfiler')?.commands
        .find(command => command.name === 'startSampling')?.parameters;
    } catch {
      deadline.throwIfAborted();
      throw allocationError('preflight', 'protocol-descriptor-unavailable', 'UNSUPPORTED_CAPABILITY');
    }
    if (!Array.isArray(parameters) || !['includeObjectsCollectedByMajorGC', 'includeObjectsCollectedByMinorGC']
      .every(name => parameters.some(parameter => parameter.name === name && parameter.type === 'boolean'))) {
      throw allocationError('preflight', 'inclusion-flags-unavailable', 'UNSUPPORTED_CAPABILITY');
    }
  }

  async function appCounterPasses({ locator, value }) {
    checkTarget();
    const { count, elements } = await resolveLocator(locator);
    try {
      if (count > 1) throw failure('INVALID_ARGUMENT', 'The app counter locator is ambiguous.');
      return count === 1 && await elements[0].evaluate((node, expected) =>
        node.getAttribute('data-ad-memory-count') === String(expected), value);
    } finally { await Promise.allSettled(elements.map(handle => handle.dispose())); }
  }

  async function memory(args, { signal, paths, phase, artifactId }) {
    function preflight() {
      checkTarget();
      for (const scenario of [args.scenario, args.prepare, args.load, args.cleanup].filter(Boolean)) {
        validateScenarioTargets(scenario, page.url(), config.allowOrigins);
        if (scenario.measurement.frames) throw failure('INVALID_ARGUMENT', 'Frame evidence requires a separate recording from memory capture.');
        if (scenario.measurement.maxCaptureMs > 20000 || scenario.steps.some(step => ['navigate', 'reload'].includes(step.action))) {
          throw failure('INVALID_ARGUMENT', 'Memory phases require a bounded workload in the same live document.');
        }
      }
    }
    if (args.mode === 'snapshot') preflight();
    const symbolBuild = args.mode === 'sampling' && args.scenario.reset.cache === 'cold' &&
      buildPin && config.sourceMapDir && config.staticIndex?.origin === buildPin.origin &&
      config.staticIndex.indexHash === buildPin.descriptor.staticIndexSha256;
    return collectMainMemory({ args, signal, paths, phase, cdp, close, document: () => documents.snapshot(),
      sessionTarget: targetId, prepare: prepareScenario,
      ...(symbolBuild && { buildPin, buildMonitor }),
      preflight: async () => {
        preflight();
        if (args.mode === 'sampling' && args.inclusion === 'minor-and-major') await checkCollectedSampling(signal);
      },
      send: (name, data) => upstream('cdp', name, undefined, () => cdp.send(name, data), { artifactId }),
      checkPredicate: (predicate, initialPageErrors) => predicate.kind === 'appCounter'
        ? appCounterPasses(predicate) : conditionPasses(predicate, initialPageErrors),
      perform: async (scenario, parent, { verifyAfterSettle = false } = {}) => {
        const actionSignal = limitedSignal(parent, scenario.measurement.maxCaptureMs);
        try {
          const initialPageErrors = pageErrors;
          const outcomes = await execute(scenario, actionSignal, initialPageErrors);
          await abortable(delay(scenario.measurement.settleMs, undefined, { signal: actionSignal }), actionSignal);
          if (verifyAfterSettle) {
            for (const assertion of scenario.assertions) {
              outcomes.assertions.push(await runAssertion(assertion, initialPageErrors, actionSignal));
            }
          }
          actionSignal.throwIfAborted();
          return { ...outcomes, passed: outcomes.steps.length === scenario.steps.length * (scenario.repeat ?? 1) &&
            [...outcomes.steps, ...outcomes.assertions].every(step => step.status === 'pass') };
        } catch (error) {
          if (runningMutation) await close().catch(() => {});
          throw error;
        }
      },
    });
  }

  async function capture(scenario, { tracePath, traceQuotaBytes, signal: runSignal, runId, mode = 'standard', phase = () => {}, onWarmup, buildObservation }) {
    const traceExpected = capturesTrace(mode);
    const cpuMode = mode === cpuCaptureProfile;
    if (cpuMode && scenario.measurement.maxCaptureMs > cpuMaxDurationMs) {
      throw failure('LIMIT_EXCEEDED', 'CPU profiling duration exceeds its configured window.');
    }
    if (traceExpected) {
      const withinRoot = relative(root, resolve(tracePath));
      if (!withinRoot || isAbsolute(withinRoot) || withinRoot.split(sep)[0] === '..' || !tracePath.endsWith('.json.gz')) {
        throw failure('UNSAFE_ARTIFACT', 'The trace path must be allocated inside the diagnostic store.');
      }
    }
    const resetStarted = performance.now();
    const initialPageErrors = await prepareScenario(scenario, runSignal, onWarmup);
    const resetAndWarmupMs = performance.now() - resetStarted;
    const frames = scenario.measurement.frames;
    let frameEnded = false;
    const extendedObservers = mode === 'extended' || mode === directTraceProfile;
    const sources = ['event-timing', 'long-task', ...(extendedObservers ? ['browser-loaf'] : [])];
    let documentCapture;
    let active = false;
    let trace = false;
    const outcomes = { steps: [], assertions: [], windows: [] };
    let primaryError;
    let capturedDocuments = { segments: [], gaps: [] };
    let network;
    let runtimeStart;
    let runtimeErrorOffset;
    let runtimeEnd;
    let captureErrors;
    let traceLimitExceeded = false;
    let traceCapture;
    const direct = isDirectTrace(mode) ? traces.direct(tracePath, traceQuotaBytes,
      (name, task) => upstream('cdp', `trace.${name}`, undefined, task, { runId }), mode) : undefined;
    const releaseLegacy = traceExpected && !direct ? traces.claim() : undefined;
    const cpu = cpuMode ? startCpuCollector({
      send: (name, args = {}) => upstream('cdp', name, undefined, () => cdp.send(name, args), { runId }),
      close, signal: runSignal,
    }) : undefined;
    let cpuResult;
    const limitations = ['Browser PerformanceObserver covers the managed top-level document after setup.'];
    if (direct) {
      limitations.push(`Trace profile ${traceProfiles[mode].version} uses browser-global tracing with renderer categories. DevTools insights, screenshots and broad GPU/compositor categories are excluded.`);
    } else if (traceExpected) limitations.push('Raw DevTools traces can contain screenshots and are private.');
    else if (cpuMode) limitations.push('Main renderer CPU profile is sampled wall weight in a separate diagnostic pass.');
    let durationMs;
    let timedOutMutation = false;
    const networkCollector = createNetworkCollector(cdp, runId, targetId, OBSERVATION_LIMIT, CDPSessionEvent.Disconnected);
    try {
      if (buildMonitor) buildObservation.start = buildMonitor.begin();
      if (direct) {
        try { await direct.start(runSignal); }
        catch {
          // A trace preflight or dispatch failure does not invalidate independent telemetry.
          runSignal.throwIfAborted();
          void direct.finish();
        }
      } else if (traceExpected) {
        // Stop still runs when upstream start returns an unknown outcome.
        active = true;
        await callTool('performance_start_trace', { pageId, reload: false, autoStop: false }, runSignal, undefined, runId);
      }
      const captureSignal = limitedSignal(runSignal, scenario.measurement.maxCaptureMs);
      if (frames) {
        networkCollector.markStart(await networkTick(runId, captureSignal));
        if (cpu) await cpu.begin(captureSignal);
      }
      try {
        documentCapture = documents.capture(randomUUID(), extendedObservers, OBSERVATION_LIMIT, runId, frames);
        await documentCapture.start();
      } catch (error) {
        limitations.push('Document observer registration did not finish; the owned browser was closed.');
        await close().catch(() => {});
        if (captureSignal.aborted) throw abortError(captureSignal);
        throw failure('CAPTURE_FAILED', 'Document observer registration did not finish.');
      }
      if (!frames) {
        networkCollector.markStart(await networkTick(runId, captureSignal));
        if (cpu) await cpu.begin(captureSignal);
      }
      const actionsStart = performance.now();
      runtimeStart = actionsStart;
      runtimeErrorOffset = pageErrors;
      if (direct || cpu) phase('actions');
      await execute(scenario, captureSignal, initialPageErrors, documentCapture, outcomes);
      durationMs = performance.now() - actionsStart;
      await abortable(delay(scenario.measurement.settleMs, undefined, { signal: captureSignal }), captureSignal);
      if (frames) {
        frameEnded = await documentCapture.endFrames();
        if (captureSignal.aborted) {
          frameEnded = false;
          throw abortError(captureSignal);
        }
      }
      networkCollector.markEnd(await networkTick(runId, captureSignal));
      if (!closed && !captureSignal.aborted) runtimeEnd = performance.now();
      captureErrors = pageErrors - runtimeErrorOffset;
    } catch (error) {
      primaryError = error;
      timedOutMutation = Boolean(runningMutation);
    } finally {
      network = networkCollector.stop();
      if (frames && !frameEnded && documentCapture && !closed) await documentCapture.endFrames();
      if (cpu) {
        phase('finalize');
        cpuResult = await cpu.finish();
        if (cpuResult.code) limitations.push('CPU profiling cleanup did not confirm the original isolate.');
      }
      if (documentCapture && !closed) {
        capturedDocuments = await documentCapture.stop();
        if (!capturedDocuments.registrationRemoved) {
          limitations.push('Document observer cleanup did not finish; the owned browser was closed.');
          await close().catch(() => {});
        }
      }
      captureErrors ??= pageErrors - (runtimeErrorOffset ?? initialPageErrors);
      if (direct) {
        phase('finalize');
        traceCapture = await direct.finish();
        traceCapture.phaseMs.resetAndWarmup = resetAndWarmupMs;
        if (Number.isFinite(durationMs)) traceCapture.phaseMs.workload = durationMs;
        trace = traceCapture.status === 'complete';
        if (traceCapture.windowEnd === 'duration-limit') {
          limitations.push('The trace ended at its profile duration limit. Its window is shorter than the requested measurement window.');
        }
        if (traceCapture.requiresBrowserClose) {
          limitations.push('Direct tracing could not confirm resource cleanup; the owned browser was closed.');
          await close().catch(() => {});
        }
      } else if (active) {
        try {
          await callTool('performance_stop_trace', { pageId, filePath: tracePath }, undefined, 12000, runId);
          const file = await stat(tracePath);
          traceLimitExceeded = file.size > TRACE_LIMIT;
          trace = file.isFile() && file.size > 0 && !traceLimitExceeded;
          if (trace) await chmod(tracePath, 0o600);
          else if (traceLimitExceeded) await rm(tracePath, { force: true });
        } catch {
          limitations.push('The DevTools trace could not be finalized; the owned browser was closed.');
          await close().catch(() => {});
        }
      }
      releaseLegacy?.();
      if (buildMonitor && buildObservation.start && !primaryError && !runSignal.aborted && !closed) {
        try { buildObservation.end = buildMonitor.end(); }
        catch (error) { primaryError = error; }
      }
    }
    if (timedOutMutation) {
      limitations.push('An in-flight browser mutation was interrupted; the owned browser was closed.');
      await close().catch(() => {});
    }
    if (traceLimitExceeded) limitations.push('The DevTools trace exceeded the 128 MiB compressed limit after export.');
    const runtimeComplete = Number.isFinite(runtimeEnd) && runtimeEnd > runtimeStart;
    const browserEvidence = documentEvidence(runId, targetId, capturedDocuments, sources, runtimeComplete);
    limitations.push(...capturedDocuments.gaps);
    if (capturedDocuments.segments.length > 1) limitations.push('Multi-document observer coverage does not provide a single Perfetto clock mapping.');
    const frameEvidence = frames ? normalizeFrameEvidence(runId, targetId, capturedDocuments, frames,
      !frameEnded || Boolean(primaryError) || runSignal.aborted) : undefined;
    const phases = scenario.schemaVersion === 2 ? phaseEvidence(runId, scenario, outcomes.windows) : undefined;
    const runtimeContext = { clockId: 'runtime', targetId };
    const errors = Array.from({ length: Math.min(OBSERVATION_LIMIT, captureErrors) }, (_, index) =>
      browserObservation(runId, 'runtime', 'console-error', index, runtimeContext,
        { count: measured(1, 'count', 'cdp-runtime-exception-thrown') }, undefined,
        { uncaught: true, ...errorLocations.get((runtimeErrorOffset ?? initialPageErrors) + index + 1) }));
    const runtimeCoverage = coverageEntry('runtime', errors,
      { scope: { targetId }, dropped: Math.max(0, captureErrors - OBSERVATION_LIMIT) });
    if (runtimeComplete) {
      runtimeCoverage.adapterVersion = observerVersion;
      runtimeCoverage.interval = { clockId: 'runtime', startMs: 0, endMs: runtimeEnd - runtimeStart };
      runtimeCoverage.limits = { windowDefinition: runtimeWindow, maxEntries: OBSERVATION_LIMIT };
    }
    const coverage = [...browserEvidence.coverage, ...(frameEvidence?.coverage ?? []), ...(phases?.coverage ?? []), network.coverage, runtimeCoverage];
    const scripts = cpuResult?.stable && !primaryError && !cpuResult.code && !closed && config.staticIndex?.origin === url.origin ?
      await collectScriptIdentities({ ...cpuResult, frames: Array.isArray(cpuResult.profile?.nodes) && cpuResult.profile.nodes.length <= 8192
          ? cpuResult.profile.nodes.map(node => node?.callFrame) : undefined, origin: url.origin, cdp, close, signal: runSignal,
        send: (name, args = {}) => upstream('cdp', name, undefined, () => cdp.send(name, args), { runId }) }) : undefined;
    const cpuEvidence = cpuMode ? normalizeCpuProfile(runId, cpuResult?.profile, {
      targetId, isolateId: cpuResult?.isolateId, origin: url.origin,
      stable: cpuResult?.stable && !primaryError && !cpuResult.code, scripts,
    }) : undefined;
    if (cpuEvidence) coverage.push(cpuEvidence.coverage);
    const webmcp = mode !== baselineProfile && config.webmcp && !config.appDiagnosticApprovals?.length && !closed && !primaryError ? await readWebMcp(page, url.origin, runId, runSignal) : undefined;
    if (traceExpected && !trace) limitations.push('No bounded Chrome trace is available for this run.');
    if (traceCapture?.errorCode === 'LIMIT_EXCEEDED' || traceCapture?.windowEnd === 'duration-limit') {
      limitations.push('For further trace diagnostics, plan a separate shorter scenario or select a narrower trace profile.');
    }
    const captured = {
      steps: outcomes.steps, assertions: outcomes.assertions, trace, traceCapture, durationMs, cpuProfile: cpuEvidence?.raw,
      status: outcomes.windows[0]?.status === 'fail' ? 'failed' :
        (!traceExpected || (trace && traceCapture?.windowEnd !== 'duration-limit')) && coverage.every(entry => entry.status === 'complete') ? 'completed' : 'partial',
      limitations,
      observations: [...browserEvidence.observations, ...(frameEvidence?.observations ?? []), ...(phases?.observations ?? []), ...network.observations, ...errors,
        ...(webmcp?.observations ?? []), ...(cpuEvidence?.observations ?? [])],
      coverage: [...coverage, ...(webmcp?.coverage ?? [])], clockMarkers: browserEvidence.clockMarkers,
      clocks: [
        ...browserEvidence.clocks, ...(frameEvidence?.clocks ?? []), ...(phases?.clocks ?? []),
        network.clock, { clockId: 'runtime', nativeUnit: 'ms', status: runtimeComplete ? 'verified' : 'unverified', method: 'uncaught-page-error-count' },
        ...(webmcp?.clocks ?? []), ...(cpuEvidence?.clocks ?? []),
      ],
    };
    if (primaryError) throw Object.assign(primaryError, { captured: { ...captured, status: 'partial' } });
    return captured;
  }

  async function snapshot(view = 'dom', signal) {
    const epoch = documents.epoch();
    const initialUrl = page.url();
    function currentOrigin() {
      if (closed || page.isClosed() || documents.epoch() !== epoch) throw failure('STALE_PAGE');
      checkTarget();
      const origin = new URL(page.url()).origin;
      if (view === 'screenshot' && !config.screenshotOrigins?.includes(origin)) throw failure('UNSUPPORTED_CAPABILITY');
      if (signal?.aborted) throw abortError(signal);
      return origin;
    }

    try {
      const origin = currentOrigin();
      const verifyCurrent = () => {
        currentOrigin();
        if (page.url() !== initialUrl) throw failure('STALE_PAGE');
      };
      const identity = documentIdentitySchema.safeParse(await documents.snapshot());
      verifyCurrent();
      if (!identity.success) throw failure('INCOMPATIBLE_BACKEND');
      if (identity.data.navigationEpoch !== epoch) throw failure('STALE_PAGE');
      const result = { url: origin.length <= 256 ? origin : undefined, ...identity.data };
      if (view === 'summary') return result;
      if (view === 'dom') {
        const data = await domSnapshot(documents.read);
        verifyCurrent();
        return { ...result, ...data };
      }
      if (view === 'workers' || view === 'graphics') {
        const deadline = limitedSignal(signal, 2500);
        const frameId = documents.mainFrame();
        const name = view === 'workers' ? 'Target.getTargets' : 'SystemInfo.getInfo';
        const response = await abortable(upstream('cdp', name, undefined, async () => {
          if (deadline.aborted) throw abortError(deadline);
          if (view === 'workers') {
            return cdp.send('Target.getTargets', { filter: [{ type: 'worker' }, { exclude: true }] }, { timeout: 2000 });
          }
          const system = await browserSession();
          if (deadline.aborted) throw abortError(deadline);
          return system.send('SystemInfo.getInfo', {}, { timeout: 2000 });
        }), deadline);
        verifyCurrent();
        if (view === 'workers') {
          return { ...result, workers: workerInventory(response, { frameId, origin, documentId: result.documentId }) };
        }
        return { ...result, graphics: graphicsInventory(response) };
      }
      const image = await capturePageImage((name, params) =>
        upstream('cdp', name, undefined, () => cdp.send(name, params, { timeout: 2000 })));
      verifyCurrent();
      const metadata = await savePageImage(profile, image, verifyCurrent);
      return { ...result, screenshot: { ...metadata, path: `${basename(profile)}/page-screenshot.jpg` } };
    } catch (error) {
      // Navigation or closure can invalidate an in-flight CDP command before its reply.
      currentOrigin();
      if (page.url() !== initialUrl) throw failure('STALE_PAGE');
      if (error.name === 'TimeoutError' || error.message?.includes('timed out')) throw failure('TIMEOUT');
      if (error.originalMessage?.endsWith("wasn't found")) throw failure('UNSUPPORTED_CAPABILITY');
      throw error;
    }
  }

  try {
    await writeFile(configurationFile, '{}', { mode: 0o600 });
    browser = await puppeteer.launch({ executablePath: chrome, headless, userDataDir: profile,
      handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false, timeout: 10000, protocolTimeout: 15000,
      ignoreDefaultArgs: ['--disable-popup-blocking'], env: ownedEnvironment(), downloadBehavior: { policy: 'deny' },
      args: ['--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0', '--enable-logging=stderr', '--disable-component-update',
        ...(config.webmcp ? ['--enable-blink-features=WebMCP,WebMCPTesting', '--enable-features=WebMCP'] : [])] });
    if (signal?.aborted) throw abortError(signal);
    const endpoint = new URL(browser.wsEndpoint());
    if (endpoint.protocol !== 'ws:' || endpoint.hostname !== '127.0.0.1') throw failure('INCOMPATIBLE_BACKEND', 'Chrome did not use the owned loopback endpoint.');
    const pages = await browser.pages();
    if (pages.length !== 1 || pages[0].url() !== 'about:blank') throw failure('INCOMPATIBLE_BACKEND', 'The owned Chrome profile must have one initial blank page.');
    [page] = pages;
    browser.on('disconnected', () => { disconnected = true; });
    browser.on('targetcreated', target => {
      if (target.type() === 'page' && target !== page.target()) void target.page().then(popup => popup?.close()).catch(() => {});
    });
    page.on('popup', popup => { void popup.close().catch(() => {}); });
    await page.setRequestInterception(true);
    page.on('request', request => {
      if (request.isInterceptResolutionHandled()) return;
      let permitted = true;
      if (request.isNavigationRequest() && request.frame() === page.mainFrame()) {
        try { intendedUrl(request.url(), allowedOrigins); }
        catch { blockedNavigation = true; permitted = false; }
      }
      void (permitted ? request.continue() : request.abort('blockedbyclient')).catch(() => {});
    });
    cdp = await page.createCDPSession();
    const { targetInfo } = await upstream('cdp', 'Target.getTargetInfo', {}, () => cdp.send('Target.getTargetInfo'));
    targetId = `cdp-${targetInfo.targetId}`;
    cdp.on('Runtime.exceptionThrown', ({ exceptionDetails }) => {
      pageErrors++;
      if (errorLocations.size >= OBSERVATION_LIMIT) errorLocations.delete(errorLocations.keys().next().value);
      errorLocations.set(pageErrors, generatedLocation(exceptionDetails, url.origin));
    });
    await upstream('cdp', 'Runtime.enable', {}, () => cdp.send('Runtime.enable'));
    documents = await createDocumentTracker(cdp, (method, execute, runId) => upstream('cdp', method, undefined, execute, { runId }));
    await upstream('cdp', 'Network.enable', {}, () => cdp.send('Network.enable'));
    await abortable(upstream('cdp', 'Performance.enable', { timeDomain: 'timeTicks' },
      () => cdp.send('Performance.enable', { timeDomain: 'timeTicks' })), limitedSignal(signal, 500)).catch(() => {});
    if (buildPin) {
      await page.setCacheEnabled(false);
      await page.setBypassServiceWorker(true);
      buildMonitor = watchBuild(buildPin, page, cdp);
    }
    client = new Client({ name: 'agentic-debugger', version });
    transport = new StdioClientTransport({ command: process.execPath, cwd: profile, maxBufferSize: 512 * 1024, stderr: 'ignore',
      args: [devtools.bin, `--config=${configurationFile}`, `--wsEndpoint=${endpoint.href}`, `--filesystemRoot=${root}`,
        '--pageIdRouting', '--experimentalStructuredContent', '--no-performanceCrux', '--no-usageStatistics', '--no-javascriptEvaluation', '--no-fileNavigations', '--no-sourceMaps'],
      env: ownedEnvironment({ CHROME_DEVTOOLS_MCP_NO_USAGE_STATISTICS: '1', CHROME_DEVTOOLS_MCP_NO_UPDATE_CHECKS: '1' }) });
    client.onclose = () => { disconnected = true; };
    await upstream('devtools-mcp', 'initialize', undefined, () => client.connect(transport, { timeout: 10000, signal }));
    if (client.getServerVersion()?.version !== devtools.version) throw failure('INCOMPATIBLE_BACKEND', 'The DevTools MCP handshake version did not match the installed dependency.');
    const { tools } = await upstream('devtools-mcp', 'tools/list', {}, () => client.listTools(undefined, { timeout: 5000, signal }));
    const toolSchemas = captureToolSchemas(tools);
    // Bind on the single owned blank tab before app code can open popups or change routes.
    pageId = upstreamPageId(await callTool('list_pages', {}, signal), 'about:blank');
    const associatedPages = await browser.pages();
    if (associatedPages.length !== 1 || associatedPages[0] !== page || page.url() !== 'about:blank') {
      throw failure('INCOMPATIBLE_BACKEND', 'DevTools MCP could not associate its only page with the owned CDP tab.');
    }
    await navigate(url.href, 12000, signal);
    buildMonitor?.assertCurrent();
    application = appDiagnostics({
      enabled: Boolean(config.webmcp), approvals: config.appDiagnosticApprovals ?? [],
      backend: config.webmcp && config.appDiagnosticApprovals?.length ? page.webmcp : undefined,
      mainFrame: () => page.mainFrame(), getUrl: () => page.url(), getDocument: () => documents.snapshot(), targetId,
      callRead: fn => upstream('cdp', 'WebMCP.invokeTool', undefined, fn),
    });
    return {
      url: () => safePageUrl(page.url()), pageOrigin: () => new URL(page.url()).origin, page: snapshot, preflight, capture, runReference, memory, close,
      isClosed: () => closed || disconnected || page?.isClosed(),
      // Private process IDs let local lifecycle probes audit only processes owned by this connection.
      ownedProcessIds: () => [browser.process()?.pid, transport.pid].filter(Number.isSafeInteger),
      application,
      metadata: { browserVersion: await browser.version(), headless, backendVersion: devtools.version,
        backendSchemaHash: createHash('sha256').update(JSON.stringify(toolSchemas)).digest('hex') },
    };
  } catch (error) {
    await close().catch(() => {});
    if (signal?.aborted) throw abortError(signal);
    if (typeof error.code === 'string' && /^[A-Z][A-Z_]{3,30}$/.test(error.code)) throw error;
    throw failure('INCOMPATIBLE_BACKEND', 'Isolated Chrome or the DevTools MCP connection could not start. Check Chrome sandbox and executable permissions.');
  }
}
