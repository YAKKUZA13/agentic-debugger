import { attestationRefSchema, attestationSchema } from './parity-attestation.mjs';
import { buildDescriptorSchema } from './evidence/build-identity.mjs';
import { createHash } from 'node:crypto';
import { Server, type Tool } from '@modelcontextprotocol/server';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { z } from 'zod';
import { appArgsSchema } from './application-diagnostics.mjs';
import { compactInspection, inspectSection } from './analysis/compact.mjs';
import { version } from './version.mjs';
import { plannerSchema } from './analysis/planner.mjs';
import { armSchema, criteriaRefSchema, registrationSchema } from './analysis/criteria.mjs';
import { researchActionSchema, researchResultSchema } from './storage/research.mjs';
import { campaignActionSchema } from './storage/campaign.mjs';
import { DebuggerError, errorEnvelope } from './errors.mjs';
import { acceptedSchema, errorSchema, jobStatusSchema } from './jobs.mjs';
import { phaseQuery } from './phase-metrics.mjs';
import { identifier, phaseId, scenarioSchema, urlSchema } from './scenario.mjs';
import { pageCapabilitiesSchema, pageResultSchema, pageView } from './page-diagnostics.mjs';
import { DiagnosticService, limits } from './service.mjs';
import { captureModes } from './trace-capture.mjs';
import { allocationInclusion, memoryActionSchema } from './memory-contract.mjs';
import { metricCatalogSchema } from './evidence/measurement-contract.mjs';
import { staticHotPathsQuery } from './analysis/static-correlation.mjs';

type Data = Record<string, unknown>;
type ToolDefinition = readonly [description: string, input: z.ZodType, output: z.ZodType, readOnly: boolean];

const object = <T extends z.ZodRawShape>(value: T) => z.strictObject(value);
const string = (max: number) => z.string().min(1).max(max);
const cursor = string(512).optional();
const requestId = string(128).optional();
const anyObject = z.record(z.string(), z.unknown());
const runList = z.array(identifier).min(1).max(20).refine(ids => new Set(ids).size === ids.length);
const resultError = object({ error: errorSchema });
const pagination = {
  truncated: z.boolean().optional(), estimatedCount: z.int().nonnegative().optional(),
  reason: string(256).optional(), nextCursor: cursor,
};
const truncatedResult = object({ ...pagination, truncated: z.literal(true), reason: string(256) });
const traceProfileSchema = object({
  version: string(128), purpose: string(128), scope: string(128), capability: string(128),
  categories: z.array(string(128)).max(16), cpuSampling: z.boolean(), gpuSampling: z.boolean(),
  maxDurationMs: z.int().positive().nullable(), browserBufferKb: z.int().positive(),
  totalInputBytes: z.int().positive(), maxSpoolBytes: z.int().positive(),
});
const backendStatus = object({
  heap: anyObject.optional(),
  sampling: object({
    version: string(64), scope: z.literal('main-isolate'), inclusion: z.array(allocationInclusion).max(2),
    availability: z.enum(['unavailable', 'runtime-preflight']), exclusive: z.literal(true),
    limits: z.record(z.string(), z.int().positive()), nativeResponse: z.literal('whole-profile'), offlineReplay: z.literal(true),
  }).optional(),
  profiles: z.record(z.string(), traceProfileSchema).optional(),
  status: z.enum(['available', 'missing', 'downloadable', 'disabled', 'experimental', 'incompatible', 'unavailable']),
  reason: string(512).optional(), version: string(64).optional(), provenance: string(256).optional(),
});
const capabilitiesResult = object({
  version: string(32), schemaVersion: z.literal(1), page: pageCapabilitiesSchema, metricCatalog: metricCatalogSchema.optional(), backends: z.record(z.string(), backendStatus),
  modes: z.array(z.enum(['standard', 'extended'])).max(2),
  limits: z.record(z.string(), z.int().positive()), offline: z.boolean(), readOnly: z.boolean(),
});
const inspectMetadata = {
  compactVersion: string(64).optional(), refs: anyObject.optional(), section: string(32).optional(),
  rows: z.array(anyObject).max(1000).optional(),
};
const inspectResult = z.discriminatedUnion('type', [
  object({ type: z.literal('artifact'), artifact: anyObject, ...pagination, ...inspectMetadata }),
  object({ type: z.literal('manifest'), manifest: anyObject, ...pagination, ...inspectMetadata }),
  object({ type: z.literal('report'), report: anyObject, ...pagination, ...inspectMetadata }),
  object({ type: z.literal('finding'), finding: anyObject, ...pagination, ...inspectMetadata }),
  object({ type: z.literal('observation'), observation: anyObject, sourceMap: anyObject.optional(), ...pagination, ...inspectMetadata }),
  object({ type: z.literal('comparison'), comparison: anyObject, ...pagination, ...inspectMetadata }),
  object({ type: z.literal('verification'), verification: anyObject, ...pagination, ...inspectMetadata }),
]);
const queryId = z.enum([phaseQuery, 'interaction.breakdown', 'tasks.overlap', 'cpu.topFunctions', 'cpu.callStacks', staticHotPathsQuery, 'evidence.graph', 'timeline.window', 'network.slowest', 'runtime.errors', 'layout.events', 'app.operations']);
const queryResult = object({
  queryId, sourceVersion: string(64),
  coverage: z.array(anyObject).max(12), coverageStatus: z.enum(['complete', 'partial', 'unavailable', 'not-applicable']),
  coverageTruncated: z.boolean().optional(), rows: z.array(anyObject).max(1000), truncationReason: string(64).optional(),
  graphHash: string(64).optional(), graphInput: anyObject.optional(), graphSummary: anyObject.optional(), staticSummary: anyObject.optional(), symbolSummary: anyObject.optional(), phaseSummary: anyObject.optional(),
  limitations: z.array(string(256)).max(8).optional(), view: string(32).optional(), totalKnown: z.boolean().optional(),
  ...pagination, truncated: z.boolean(), estimatedCount: z.int().nonnegative(),
});
const planResult = object({
  schemaVersion: z.literal(1), plannerVersion: string(64), focus: identifier, hypothesis: identifier, status: identifier,
  offline: z.array(anyObject).max(4), passes: z.array(anyObject).max(6), conflicts: z.array(anyObject).max(15),
  missing: z.array(anyObject).max(4), unmeasurable: z.array(anyObject).max(4),
  budget: anyObject, limitations: z.array(string(256)).max(4),
});
const metricRule = object({
  metricId: identifier,
  operator: z.enum(['decreaseByAtLeast', 'increaseByAtMost', 'lte', 'gte']),
  value: z.number(), unit: z.enum(['ms', 'count', 'ratio', 'bytes', 'fps', 'hz']),
});

const experimentSelection = { criteriaRef: criteriaRefSchema.optional(), arm: armSchema.optional() };
const hasExperimentArm = (value: { criteriaRef?: string; arm?: string }) => Boolean(value.criteriaRef) === Boolean(value.arm);
const definitions: Record<string, ToolDefinition> = {
  debug_capabilities: ['Inspect local prerequisites and metric verification support without launching Chrome.', object({}), capabilitiesResult, true],
  debug_connect: ['Open an authorized target if local Chrome capture is available. See debug_capabilities.', object({ url: urlSchema, revision: string(128).optional(), build: buildDescriptorSchema.optional(), mode: z.literal('isolated').optional(), requestId }), acceptedSchema, false],
  debug_page: ['Read an owned page summary, structural DOM snapshot, Worker inventory, browser graphics configuration, or owner-authorized local screenshot.', object({ sessionId: identifier, view: pageView.default('dom'), cursor }).refine(args => args.view === 'dom' || args.cursor === undefined), pageResultSchema, false],
  debug_record: ['Capture a declarative scenario on an owned session. Check debug_capabilities for local capture support.', object({ sessionId: identifier, scenario: scenarioSchema, capture: z.enum(captureModes).default('standard'),
    ...experimentSelection, requestId }).refine(hasExperimentArm), acceptedSchema, false],
  debug_replay: ['Replay saved steps and assertions on an owned session. Choose a capture mode when multiple modes were used.', object({ sessionId: identifier, scenarioId: identifier, revision: string(128).optional(), repetitions: z.int().min(1).max(20).default(1), capture: z.enum(captureModes).optional(),
    ...experimentSelection, requestId }).refine(hasExperimentArm), acceptedSchema, false],
  debug_diagnose: ['Analyze a saved run and return a report reference without changing the browser.', object({ runId: identifier, focus: z.enum(['auto', 'responsiveness', 'network', 'cpu', 'rendering', 'runtime']).default('auto'), requestId }), acceptedSchema, false],
  debug_memory: ['Inspect private heap artifacts, replay allocation profiles, or capture main-renderer memory if local prerequisites are met. See debug_capabilities.', memoryActionSchema, anyObject, false],
  debug_inspect: ['Read a manifest, finding, observation, or report by its opaque reference.', object({ runId: identifier, refId: identifier, detail: z.enum(['summary', 'evidence', 'compact']).default('summary'), cursor,
    section: z.enum(['coverage', 'findings', 'metrics', 'checks']).optional(),
    metricId: identifier.optional(), arm: z.enum(['baseline', 'current']).optional() }).refine(
    value => Boolean(value.arm) === Boolean(value.metricId) && !(value.section && (value.metricId || value.detail === 'compact')) &&
      !(value.detail === 'compact' && value.cursor)), inspectResult, true],
  debug_query: ['Query bounded saved evidence using a predefined query.', object({
    runId: identifier, queryId,
    parameters: object({ windowStartMs: z.number().optional(), windowEndMs: z.number().optional(), clockId: identifier.optional(), threadId: identifier.optional(), interactionId: z.union([identifier, z.int().nonnegative()]).optional(), topK: z.int().min(1).max(1000).optional(),
      level: z.enum(['step', 'phase', 'cycle', 'scenario']).optional(), phaseId: phaseId.optional(), stepId: identifier.optional(), iteration: z.int().min(1).max(20).optional(),
      symbolize: z.literal(true).optional(), symbolView: z.literal('frames').optional(),
      graphView: z.enum(['links', 'nodes', 'counterevidence', 'overlap']).optional(), graphFocus: identifier.optional() }).prefault({}),
    limit: z.int().min(1).max(1000).optional(), cursor,
  }), queryResult, true],
  debug_plan: ['Plan bounded offline queries and separate diagnostic passes for a typed hypothesis.', plannerSchema, planResult, true],
  debug_criteria: ['Register immutable experiment criteria before collecting attempts.', object({ plan: registrationSchema, requestId }), acceptedSchema, false],
  debug_research: ['Create or read a private research journal, or append a hypothesis with verified local evidence references.', researchActionSchema, researchResultSchema, false],
  debug_campaign: ['Plan a criteria-bound campaign, check one arm, record the scheduled attempt, or reconcile interrupted work.', campaignActionSchema, acceptedSchema, false],
  debug_import_attestation: ['Import a bounded external parity artifact signed by the preregistered owner-approved runner.', object({ artifact: attestationSchema, requestId }), acceptedSchema, false],
  debug_app: ['List or read an explicitly approved main-frame application diagnostic. Poll its bounded job.', appArgsSchema, acceptedSchema, false],
  debug_compare: ['Compare saved runs. See the metric catalog in debug_capabilities for registered v2 definitions and capture prerequisites.', object({ baselineRunIds: runList, currentRunIds: runList, metricIds: z.array(identifier).min(1).max(32).optional(),
    schemaVersion: z.union([z.literal(1), z.literal(2)]).optional(), criteriaRef: criteriaRefSchema.optional(),
    matching: object({ pairing: z.enum(['unpaired', 'ordered-pairs']).optional(), maxExcludedPerArm: z.int().min(0).max(20).optional() }).optional(), requestId }), acceptedSchema, false],
  debug_verify: ['Evaluate typed criteria against a saved comparison. Registered metrics still require eligible evidence for a verdict.', object({
    comparisonId: identifier, requestId, criteriaRef: criteriaRefSchema.optional(),
    attestationRefs: z.array(attestationRefSchema).max(16).refine(refs => new Set(refs).size === refs.length).optional(),
    criteria: object({ allFunctionalAssertionsPass: z.boolean().default(true), minSuccessfulRunsPerVariant: z.int().min(1).max(20).default(5), metrics: z.array(metricRule).max(32).default([]) }).optional(),
    intervention: object({ description: string(512), baselineRevision: string(128), currentRevision: string(128) }).optional(),
  }).refine(value => value.criteriaRef ? value.criteria === undefined && value.intervention === undefined : value.criteria !== undefined && value.attestationRefs === undefined), acceptedSchema, false],
  debug_status: ['Poll a diagnostic job and read its terminal result.', object({ jobId: identifier }), jobStatusSchema, true],
  debug_cancel: ['Request cancellation of an owned job. Poll until cleanup finishes.', object({ jobId: identifier }), jobStatusSchema, false],
  debug_export: ['Create a local diagnostic bundle. Owner configuration controls raw trace export.', object({ runIds: runList, includeRaw: z.boolean().default(false), requestId }), acceptedSchema, false],
  debug_close: ['Close the owned browser session and release its child processes.', object({ sessionId: identifier, requestId }), acceptedSchema, false],
};

const resources = [
  { uri: 'debug://capabilities', name: 'Diagnostic capabilities', mimeType: 'application/json' },
  { uri: 'debug://index', name: 'Saved diagnostics index', mimeType: 'application/json' },
  { uri: 'debug://guide', name: 'Diagnostic workflow', mimeType: 'text/plain' },
  { uri: 'debug://usage', name: 'Local audit usage summary', mimeType: 'application/json' },
];

const hash = (input: unknown) => createHash('sha256').update(JSON.stringify(input)).digest('base64url');
const byteSize = (result: unknown) => Buffer.byteLength(JSON.stringify(result), 'utf8');
const asData = (value: unknown): Data => value && typeof value === 'object' && !Array.isArray(value) ? value as Data : {};
const asList = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
const errorResult = (error: unknown) => {
  const body = errorEnvelope(error);
  return { isError: true, content: [{ type: 'text' as const, text: body.message }], structuredContent: { error: body } };
};

function render(value: Data, text = 'Diagnostic result available in structuredContent.') {
  return { structuredContent: value, content: [{ type: 'text' as const, text }] };
}

function paginate(value: Data, input: Data, cursorScope: string, text: string) {
  const lists = [
    { key: 'findings', nested: 'report' }, { key: 'rows' }, { key: 'elements' },
    { key: 'nodes' }, { key: 'entries' }, { key: 'messages' }, { key: 'checks', nested: 'verification' }, { key: 'results', nested: 'verification' },
    { key: 'attempts', nested: 'comparison' }, { key: 'metrics', nested: 'comparison', dictionary: true },
  ];
  const list = lists.find(({ key, nested, dictionary }) => {
    const items = (nested ? asData(value[nested]) : value)[key];
    return dictionary ? Boolean(items && typeof items === 'object' && !Array.isArray(items)) : Array.isArray(items);
  });
  if (!list) {
    if (input.cursor !== undefined && cursorScope !== 'debug_query' && cursorScope !== 'debug_memory') throw new DebuggerError('INVALID_ARGUMENT');
    const result = render(value, text);
    if (byteSize(result) <= limits.outputBytes) return result;
    return render({ truncated: true, reason: 'response byte limit' }, 'The result exceeded the response byte limit.');
  }
  if ((cursorScope === 'debug_query' || cursorScope === 'debug_memory' && value.queryId === 'allocation.callsites') &&
      byteSize(render(value, text)) <= limits.outputBytes) return render(value, text);
  const parent = list.nested ? asData(value[list.nested]) : value;
  const items = parent[list.key];
  const rows = list.dictionary ? Object.entries(asData(items)) : asList(items);
  const digest = hash([cursorScope, { ...input, cursor: undefined }, value]);
  const start = typeof input.cursor !== 'string' || cursorScope === 'debug_query' ? 0 : Number(input.cursor.split('.')[1]);
  if (!Number.isSafeInteger(start) || start < 0 || start >= Math.max(1, rows.length) ||
      (input.cursor !== undefined && cursorScope !== 'debug_query' && input.cursor !== `${digest}.${start}`)) {
    throw new DebuggerError('INVALID_ARGUMENT');
  }
  const { dictionary, nested, key } = list;
  function page(end: number) {
    const subset = dictionary ? Object.fromEntries(Object.entries(asData(items)).slice(start, end)) : rows.slice(start, end);
    const content = nested ? { ...value, [nested]: { ...parent, [key]: subset } } : { ...value, [key]: subset };
    if (end < rows.length) {
      content.truncated = true;
      content.estimatedCount = rows.length;
      content.reason = 'response byte limit';
      if (cursorScope !== 'debug_query') content.nextCursor = `${digest}.${end}`;
    }
    return render(content, text);
  }
  let end = rows.length;
  let result = page(end);
  while (byteSize(result) > limits.outputBytes && end > start) {
    end = start + Math.floor((end - start) / 2);
    result = page(end);
  }
  if (byteSize(result) > limits.outputBytes || (end === start && start < rows.length)) {
    return render({ truncated: true, estimatedCount: rows.length, reason: 'individual result exceeds response byte limit' }, 'Request more specific evidence.');
  }
  return result;
}

function humanSummary(name: string, value: Data) {
  if (value.jobId && value.accepted) return `Accepted ${value.jobId}. Poll debug_status.`;
  if (value.state) {
    const refs = asData(value.result);
    const application = asData(refs.application);
    if (application.type === 'catalog') {
      return JSON.stringify(asList(application.tools).map(item => {
        const tool = asData(item);
        return { id: tool.id, name: tool.name, backend: tool.backend };
      }));
    }
    if (application.type === 'observation') {
      return JSON.stringify({ quality: application.quality, toolRef: asData(application.tool).id, counters: application.counters });
    }
    const ids = [refs.sessionId, ...asList(refs.runIds), refs.reportId, refs.comparisonId, refs.verificationId, refs.artifactId, refs.criteriaId, refs.experimentId, refs.scenarioId, refs.campaignId].filter(Boolean);
    return [value.state, refs.campaignStatus, refs.verdict, ...ids, asData(value.error).message].filter(Boolean).join(' ').slice(0, 2048);
  }
  if (name === 'debug_plan') return JSON.stringify(value);
  if (name === 'debug_query') return `${asList(value.rows).length} rows of saved evidence.`;
  if (name === 'debug_inspect' && value.type === 'verification') {
    const verification = asData(value.verification);
    return 'Verification ' + (verification.acceptanceStatus ?? verification.status ?? 'unavailable') + '. Details are in structuredContent.';
  }
  if (name === 'debug_inspect') return `${value.type ?? 'Saved'} details are in structuredContent.`;
  if (name === 'debug_capabilities') return `Agentic Debugger ${value.version}${value.readOnly ? ' read-only store' : ''}.`;
  if (name === 'debug_research') {
    const journal = value.operation === 'read' ? asData(value.summary) : value;
    return `Research ${journal.researchId} revision ${journal.revision}.`;
  }
  return 'Page details are in structuredContent.';
}

export async function serve(config: Parameters<typeof DiagnosticService.open>[0]): Promise<void> {
  const service = await DiagnosticService.open(config);
  try { await serveWithService(service); }
  catch (error) {
    await service.shutdown();
    throw error;
  }
}

async function serveWithService(service: DiagnosticService): Promise<void> {
  const server = new Server({ name: 'agentic-debugger', version }, { capabilities: { tools: {}, resources: {} } });
  const transport = new StdioServerTransport(process.stdin, process.stdout, { maxBufferSize: limits.inputBytes + 16 * 1024 });
  const catalog: Tool[] = Object.entries(definitions).map(([name, [description, input, output, readOnly]]) => ({
    name, description,
    inputSchema: { ...JSON.parse(JSON.stringify(z.toJSONSchema(input, { io: 'input' }))), type: 'object' } as Tool['inputSchema'],
    outputSchema: { type: 'object' as const, anyOf: [z.toJSONSchema(output), z.toJSONSchema(resultError), z.toJSONSchema(truncatedResult)] },
    annotations: { readOnlyHint: readOnly, openWorldHint: ['debug_connect', 'debug_record', 'debug_replay', 'debug_campaign'].includes(name), destructiveHint: !readOnly && name !== 'debug_page' },
  }));
  async function tracked<T>(name: string, args: Data, handle: (fail: (code: string) => void) => T | Promise<T>): Promise<T> {
    const span = service.audit.begin('request', name, {
      args, inputBytes: byteSize(args), host: server.getClientVersion(),
    });
    try {
      let resourceError: string | undefined;
      const result = await service.audit.within(span, () => handle(code => { resourceError = code; }));
      const envelope = asData(result);
      const value = asData(envelope.structuredContent);
      const code = resourceError ?? asData(value.error).code;
      service.audit.finish(span, {
        outcome: code === 'CANCELLED' ? 'cancelled' : code !== undefined || envelope.isError === true ? 'failed' : value.accepted ? 'accepted' : 'ok',
        code, outputBytes: byteSize(result), refs: value,
      });
      return result;
    } catch (error) {
      const { code } = errorEnvelope(error);
      service.audit.finish(span, { code, outcome: code === 'CANCELLED' ? 'cancelled' : 'failed' });
      throw error;
    }
  }

  server.setRequestHandler('tools/list', () => tracked('tools/list', {}, () => ({ tools: catalog })));
  server.setRequestHandler('tools/call', ({ params }, ctx) => tracked(Object.hasOwn(definitions, params.name) ? params.name : 'unknown', asData(params.arguments), async () => {
    try {
      if (!Object.hasOwn(definitions, params.name)) throw new DebuggerError('INVALID_ARGUMENT');
      const [, input, output] = definitions[params.name];
      const raw = params.arguments ?? {};
      if (byteSize(raw) > limits.inputBytes) throw new DebuggerError('LIMIT_EXCEEDED');
      const parsed = input.safeParse(raw);
      if (!parsed.success) throw new DebuggerError('INVALID_ARGUMENT');
      const args = asData(parsed.data);
      const value = asData(output.parse(await service.invoke(params.name, parsed.data, ctx.mcpReq.signal)));
      if (params.name === 'debug_inspect' && args.section) {
        const section = inspectSection(value, args);
        if (!section) throw new DebuggerError('INVALID_ARGUMENT');
        return paginate(asData(output.parse(section)), args, params.name, humanSummary(params.name, section));
      }
      const result = args.detail === 'compact' && params.name === 'debug_inspect'
        ? undefined : paginate(value, args, params.name, humanSummary(params.name, value));
      if (params.name === 'debug_inspect' && (!result || (result.structuredContent.truncated && !result.structuredContent.type))) {
        const compact = compactInspection(value, args);
        if (compact) {
          const bounded = asData(output.parse(compact));
          const response = render(bounded, humanSummary(params.name, bounded));
          if (byteSize(response) <= limits.outputBytes) return response;
          const minimal = asData(output.parse(compactInspection(value, args, { minimal: true })));
          const reduced = render(minimal, humanSummary(params.name, minimal));
          if (byteSize(reduced) <= limits.outputBytes) return reduced;
        }
      }
      return result ?? paginate(value, args, params.name, humanSummary(params.name, value));
    } catch (error) { return errorResult(error); }
  }));
  server.setRequestHandler('resources/list', () => tracked('resources/list', {}, () => ({ resources })));
  server.setRequestHandler('resources/templates/list', () => tracked('resources/templates/list', {}, () => ({ resourceTemplates: [
    { uriTemplate: 'debug://attestations/{attestationId}', name: 'External parity attestation', mimeType: 'application/json' },
    { uriTemplate: 'debug://criteria/{criteriaId}', name: 'Registered criteria', mimeType: 'application/json' },
    { uriTemplate: 'debug://verifications/{verificationId}', name: 'Saved verification', mimeType: 'application/json' },
    { uriTemplate: 'debug://verifications/{verificationId}/markdown', name: 'Saved verification summary', mimeType: 'text/markdown' },
  ] })));
  server.setRequestHandler('resources/read', ({ params }) => tracked('resources/read', params, async fail => {
    try {
      const { mimeType, value, text } = await service.readResource(params.uri);
      const data = text ?? JSON.stringify(value);
      const result = { contents: [{ uri: params.uri, mimeType, text: data }] };
      if (byteSize(result) <= limits.outputBytes) return result;
      const reportRef = /^debug:\/\/runs\/(run-[a-f0-9-]{36})\/report$/.exec(params.uri);
      if (reportRef && value) {
        const compact = compactInspection({ type: 'report', report: value }, { runId: reportRef[1] }, { minimal: true });
        const compactResult = { contents: [{ uri: params.uri, mimeType, text: JSON.stringify(asData(compact).report) }] };
        if (byteSize(compactResult) <= limits.outputBytes) return compactResult;
      }
      return { contents: [{ uri: params.uri, mimeType, text: JSON.stringify({
        truncated: true, reason: 'Resource exceeds the response byte limit. Use debug_inspect with a report reference.',
      }) }] };
    } catch (error) {
      const body = errorEnvelope(error);
      fail(body.code);
      return { contents: [{ uri: params.uri, mimeType: 'application/json', text: JSON.stringify({ error: body }) }] };
    }
  }));

  let closing: Promise<void> | undefined;
  function close(): Promise<void> {
    closing ??= (async () => {
      try { await service.shutdown(); }
      finally {
        await server.close();
        process.removeListener('SIGINT', stop);
        process.removeListener('SIGTERM', stop);
      }
    })();
    return closing;
  }
  function stop() {
    void close().catch(() => {
      process.stderr.write('Diagnostic cleanup failed.\n');
      process.exitCode = 1;
    });
  }

  server.onclose = stop;
  server.onerror = () => { process.stderr.write('MCP transport error.\n'); };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  const startup = service.audit.begin('lifecycle', 'stdio.start');
  try {
    await server.connect(transport);
    service.audit.finish(startup);
  } catch (error) {
    service.audit.finish(startup, { outcome: 'failed', code: errorEnvelope(error).code });
    await close();
    throw error;
  }
}
