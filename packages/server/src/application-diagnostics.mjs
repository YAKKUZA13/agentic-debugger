import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { DebuggerError } from './errors.mjs';
import { semanticHash } from './evidence/index.mjs';

import {
  appBackend as categorySchema, appName, appNamePattern as namePattern, appValue, digestPattern, evaluateAppPredicate,
} from './app-assertions.mjs';

const protocolVersion = 'pinned-webmcp-main-read-v1';
const protectedName = /secret|password|token|credential|cookie|authorization|access[_-]?key/i;
const budgetMs = 1800;
const maxOutputBytes = 8192;
const maxTools = 64;
const inputRootKeys = new Set(['type', 'properties', 'required', 'additionalProperties', 'title', 'description']);
const toolBackend = tool => tool.annotations?.debugging === true ? 'third-party' : 'webmcp';
const descriptorId = z.string().regex(/^app-tool-[a-f0-9-]{36}$/);

export const appArgsSchema = z.strictObject({
  operation: z.enum(['list', 'read']),
  sessionId: z.string().regex(/^session-[a-f0-9-]{36}$/),
  toolRef: descriptorId.optional(),
  requestId: z.string().min(1).max(128).optional(),
}).refine(value => (value.operation === 'read') === Boolean(value.toolRef));

const categoryState = z.strictObject({
  status: z.enum(['available', 'unavailable']), reason: z.string().max(120).optional(),
});
const scopeSchema = z.strictObject({
  sessionId: z.string().max(64), targetId: z.string().max(128), frameId: z.string().max(128),
  documentId: z.string().max(128), origin: z.string().max(256), navigationEpoch: z.int().nonnegative(),
});
const entrySchema = z.strictObject({
  id: descriptorId, backend: categorySchema, name: z.string().regex(namePattern),
  inputSchemaHash: z.string().regex(/^[a-f0-9]{64}$/),
  outputSchemaHash: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  permission: z.literal('approved-read'), discoveryGeneration: z.int().nonnegative(), scope: scopeSchema,
});
export const appResultSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('catalog'), version: z.literal(protocolVersion),
    categories: z.strictObject({ webmcp: categoryState, 'third-party': categoryState, 'third-party-event': categoryState }),
    tools: z.array(entrySchema).max(maxTools) }),
  z.strictObject({ type: z.literal('observation'), version: z.literal(protocolVersion), tool: entrySchema,
    quality: z.literal('application-reported'), observedAt: z.string().max(64), counters: z.record(appName, appValue) }),
]);

export function parseAppApproval(value) {
  try {
    const url = new URL(value);
    const parts = url.hash.slice(1).split(':');
    const [backend, name] = parts;
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search ||
        url.pathname !== '/' || parts.length !== 2 || !categorySchema.safeParse(backend).success ||
        !namePattern.test(name ?? '') || protectedName.test(name)) throw new Error();
    return { origin: url.origin, backend, name };
  } catch { throw new DebuggerError('INVALID_ARGUMENT'); }
}

function jsonSize(value) {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

function allowsEmptyInput(schema) {
  if (!schema || Array.isArray(schema) || typeof schema !== 'object' || Object.keys(schema).some(key => !inputRootKeys.has(key)) ||
      schema.type !== 'object' || (schema.required !== undefined && (!Array.isArray(schema.required) || schema.required.length)) ||
      (schema.properties !== undefined && (!schema.properties || Array.isArray(schema.properties) || typeof schema.properties !== 'object'))) return false;
  return jsonSize(schema) <= 8192;
}

export function asCounters(raw) {
  if (raw === undefined) throw new DebuggerError('UNSUPPORTED_CAPABILITY');
  if (jsonSize(raw) > maxOutputBytes) throw new DebuggerError('LIMIT_EXCEEDED');
  let value = typeof raw === 'string' ? JSON.parse(raw) : raw;
  if (Array.isArray(value?.content)) {
    if (value.isError === true || value.content.length !== 1 || value.content[0]?.type !== 'text' || typeof value.content[0].text !== 'string') {
      throw new DebuggerError('UNSUPPORTED_CAPABILITY');
    }
    value = JSON.parse(value.content[0].text);
  }
  if (!value || Array.isArray(value) || typeof value !== 'object' ||
      Object.keys(value).length !== 1 || !value.counters || Array.isArray(value.counters) || typeof value.counters !== 'object') {
    throw new DebuggerError('UNSUPPORTED_CAPABILITY');
  }
  const pairs = Object.entries(value.counters);
  if (!pairs.length || pairs.length > 32 || pairs.some(([name, count]) => !namePattern.test(name) ||
      protectedName.test(name) || !(typeof count === 'boolean' || Number.isFinite(count) ||
        (typeof count === 'string' && digestPattern.test(count))))) {
    throw new DebuggerError('UNSUPPORTED_CAPABILITY');
  }
  return Object.fromEntries(pairs.sort(([a], [b]) => a.localeCompare(b, 'en')));
}

function matchesOutput(schema, raw) {
  if (schema === undefined) return Object.values(raw).every(value => typeof value !== 'string');
  if (!schema || typeof schema !== 'object' || jsonSize(schema) > maxOutputBytes ||
      schema.type !== 'object' || !schema.properties || Object.keys(schema.properties).join() !== 'counters' ||
      (schema.required !== undefined && (!Array.isArray(schema.required) || schema.required.some(item => item !== 'counters'))) ||
      Object.keys(schema).some(key => !inputRootKeys.has(key))) return false;
  const counters = schema.properties.counters;
  if (!counters || counters.type !== 'object' || !counters.properties || Array.isArray(counters.properties) ||
      Object.keys(counters).some(key => !inputRootKeys.has(key)) ||
      (counters.required !== undefined && !Array.isArray(counters.required))) return false;
  for (const [name, value] of Object.entries(raw)) {
    const item = Object.hasOwn(counters.properties, name) ? counters.properties[name] : undefined;
    const digest = typeof value === 'string';
    if (!item || item.type !== typeof value ||
        Object.keys(item).some(key => !['type', 'title', 'description'].includes(key) && !(digest && key === 'pattern')) ||
        (digest && item.pattern !== digestPattern.source)) return false;
  }
  return (counters.required ?? []).every(name => Object.hasOwn(raw, name));
}

function catalog(tools, reason) {
  const unknown = reason || 'No approved read-only tool was discovered in the managed main frame';
  const state = backend => tools.some(tool => tool.backend === backend) ?
    { status: 'available' } : { status: 'unavailable', reason: unknown };
  return {
    type: 'catalog', version: protocolVersion, tools,
    categories: { webmcp: state('webmcp'), 'third-party': state('third-party'),
      'third-party-event': { status: 'unavailable', reason: 'Legacy event-defined tools do not expose the required read or frame provenance' } },
  };
}

function bounded(promise, signal) {
  signal.throwIfAborted();
  const { promise: rejected, reject } = Promise.withResolvers();
  const cancel = () => reject(signal.reason);
  signal.addEventListener('abort', cancel, { once: true });
  return Promise.race([promise, rejected]).finally(() => signal.removeEventListener('abort', cancel));
}

export function appDiagnostics({ enabled, approvals, backend, mainFrame, getUrl, getDocument, targetId, callRead }) {
  const records = new Map();
  let generation = 0;
  let previousScope;
  function invalidate() {
    generation += 1;
    records.clear();
  }
  if (enabled && approvals.length && backend) {
    backend.on('toolsadded', invalidate);
    backend.on('toolsremoved', invalidate);
  }

  async function scope(sessionId, signal) {
    signal.throwIfAborted();
    const url = getUrl();
    const origin = new URL(url).origin;
    const frame = mainFrame();
    const document = await bounded(getDocument(), signal);
    const value = { sessionId, origin, targetId, frameId: targetId + '-main', ...document };
    if (frame !== mainFrame() || url !== getUrl()) throw new DebuggerError('STALE_PAGE');
    const key = semanticHash([value, url]);
    if (key !== previousScope) invalidate();
    previousScope = key;
    return { key, frame, value };
  }

  function toolsFor(value, frame) {
    const all = backend?.tools() ?? [];
    if (!enabled || all.length > maxTools) return [];
    const permitted = all.filter(tool => tool.frame === frame && tool.annotations?.readOnly === true &&
      tool.annotations.readOnlyHint !== false && !tool.annotations.autosubmit &&
      tool.annotations.consequential !== true && tool.annotations?.consequentialHint !== true && tool.annotations?.destructiveHint !== true &&
      allowsEmptyInput(tool.inputSchema) && approvals.some(item => item.origin === value.origin &&
        item.backend === toolBackend(tool) && item.name === tool.name));
    return permitted.filter(tool => all.filter(candidate => candidate.frame === frame &&
      candidate.name === tool.name && toolBackend(candidate) === toolBackend(tool)).length === 1);
  }

  function schemas(tool) {
    return {
      inputSchemaHash: semanticHash(tool.inputSchema),
      ...(tool.outputSchema !== undefined && jsonSize(tool.outputSchema) <= maxOutputBytes &&
        { outputSchemaHash: semanticHash(tool.outputSchema) }),
    };
  }

  async function list(sessionId, signal) {
    if (!enabled || !approvals.length || !backend) return catalog([], 'The owner has not enabled scoped application diagnostics');
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(budgetMs)]);
    const { frame, value } = await scope(sessionId, deadline);
    const permitted = toolsFor(value, frame);
    for (const [id, record] of records) {
      const hashes = permitted.includes(record.tool) && schemas(record.tool);
      if (!hashes || record.descriptor.name !== record.tool.name || record.descriptor.backend !== toolBackend(record.tool) ||
          hashes.inputSchemaHash !== record.descriptor.inputSchemaHash ||
          hashes.outputSchemaHash !== record.descriptor.outputSchemaHash) records.delete(id);
    }
    const descriptors = permitted.map(tool => {
      const hashes = schemas(tool);
      const current = [...records.values()].find(record => record.tool === tool &&
        record.descriptor.inputSchemaHash === hashes.inputSchemaHash &&
        record.descriptor.outputSchemaHash === hashes.outputSchemaHash);
      if (current) return current.descriptor;
      const descriptor = {
        id: 'app-tool-' + randomUUID(), backend: toolBackend(tool), name: tool.name,
        ...hashes,
        permission: 'approved-read', discoveryGeneration: generation, scope: value,
      };
      records.set(descriptor.id, { descriptor, tool });
      return descriptor;
    });
    return catalog(descriptors.sort((a, b) => a.backend.localeCompare(b.backend, 'en') || a.name.localeCompare(b.name, 'en')));
  }

  async function read(sessionId, ref, signal) {
    if (!enabled || !approvals.length || !backend) throw new DebuggerError('UNSUPPORTED_CAPABILITY');
    const callSignal = AbortSignal.any([signal, AbortSignal.timeout(budgetMs)]);
    const initial = await scope(sessionId, callSignal);
    const record = records.get(ref);
    const recheck = async () => {
      const current = await scope(sessionId, callSignal);
      if (current.key !== initial.key || records.get(ref) !== record ||
          !toolsFor(current.value, current.frame).includes(record.tool) ||
          record.descriptor.name !== record.tool.name || record.descriptor.backend !== toolBackend(record.tool)) throw new DebuggerError('STALE_PAGE');
      const hashes = schemas(record.tool);
      if ((record.tool.outputSchema !== undefined && !hashes.outputSchemaHash) ||
          hashes.inputSchemaHash !== record.descriptor.inputSchemaHash ||
          hashes.outputSchemaHash !== record.descriptor.outputSchemaHash) throw new DebuggerError('STALE_PAGE');
      callSignal.throwIfAborted();
    };
    if (!record) throw new DebuggerError('STALE_PAGE');
    callSignal.throwIfAborted();
    const output = await bounded(callRead(async () => {
      await recheck();
      return record.tool.execute({}, { signal: callSignal });
    }), callSignal);
    await recheck();
    if (output.status !== 'Completed') throw new DebuggerError('UNSUPPORTED_CAPABILITY');
    let counters;
    try { counters = asCounters(output.output); }
    catch (error) {
      if (error.code === 'LIMIT_EXCEEDED') throw error;
      throw new DebuggerError('UNSUPPORTED_CAPABILITY');
    }
    if (!matchesOutput(record.tool.outputSchema, counters)) throw new DebuggerError('UNSUPPORTED_CAPABILITY');
    return { type: 'observation', version: protocolVersion, tool: record.descriptor,
      quality: 'application-reported', observedAt: new Date().toISOString(), counters };
  }

  async function assertMeasurement(sessionId, assertion, signal) {
    const { tools } = await list(sessionId, signal);
    const tool = tools.find(item => item.scope.origin === assertion.origin && item.backend === assertion.backend &&
      item.name === assertion.name && item.inputSchemaHash === assertion.inputSchemaHash &&
      (item.outputSchemaHash ?? null) === assertion.outputSchemaHash);
    if (!tool || new URL(getUrl()).pathname !== assertion.path) throw new DebuggerError('UNSUPPORTED_CAPABILITY');
    const observation = await read(sessionId, tool.id, signal);
    if (new URL(getUrl()).pathname !== assertion.path) throw new DebuggerError('STALE_PAGE');
    const value = Object.hasOwn(observation.counters, assertion.measurement) ? observation.counters[assertion.measurement] : undefined;
    const { counters: _counters, ...source } = observation;
    return {
      status: evaluateAppPredicate(value, assertion.predicate),
      measurement: { ...source, path: assertion.path, name: assertion.measurement, ...(value === undefined ? {} : { value }) },
    };
  }

  function close() {
    invalidate();
    if (enabled && approvals.length && backend) {
      backend.off('toolsadded', invalidate);
      backend.off('toolsremoved', invalidate);
    }
  }
  return { list, read, assertMeasurement, close };
}
