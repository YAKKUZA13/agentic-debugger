import type { BrowserDebugger } from './core.js';

interface Tool {
  name: string;
  description: string;
  inputSchema: object;
  annotations: { readOnlyHint: true };
  execute(args: unknown): unknown;
}

interface ModelContext {
  registerTool(tool: Tool, options: { signal: AbortSignal }): unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validLimit(value: unknown, maximum: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= maximum;
}

function integer(maximum: number) { return { type: 'integer', minimum: 1, maximum }; }

const inactive = { dispose() {} };

/** Publish read-only diagnostics in the current document when explicitly enabled. */
export async function registerWebMcp(debuggerInstance: BrowserDebugger, { enabled = false }: { enabled?: boolean } = {}) {
  if (!enabled) return { status: 'disabled' as const, ...inactive };
  const document = globalThis.document as (Document & { modelContext?: ModelContext }) | undefined;
  const context = document?.modelContext;
  if (typeof context?.registerTool !== 'function') return { status: 'unavailable' as const, ...inactive };

  const lifetime = new AbortController();
  const tools: Tool[] = [
    {
      name: 'debug_get_snapshot', description: 'Read recent application operations and browser performance signals.',
      inputSchema: { type: 'object', properties: { operations: integer(128), signals: integer(512) }, additionalProperties: false },
      annotations: { readOnlyHint: true },
      execute(args) {
        if (!isRecord(args) || Object.keys(args).some(key => key !== 'operations' && key !== 'signals')) return { error: 'invalid_arguments' };
        const operations = args.operations === undefined ? 8 : args.operations;
        const signals = args.signals === undefined ? 32 : args.signals;
        if (!validLimit(operations, 128) || !validLimit(signals, 512)) return { error: 'invalid_arguments' };
        return debuggerInstance.snapshot({ operations, signals });
      },
    },
    {
      name: 'debug_get_operation', description: 'Read a recorded operation by the ID returned in the diagnostic snapshot.',
      inputSchema: { type: 'object', properties: { id: { type: 'string', minLength: 1, maxLength: 120 } },
        required: ['id'], additionalProperties: false },
      annotations: { readOnlyHint: true },
      execute(args) {
        if (!isRecord(args) || Object.keys(args).length !== 1 || typeof args.id !== 'string' || !args.id.length || args.id.length > 120) {
          return { error: 'invalid_arguments' };
        }
        return debuggerInstance.getOperation(args.id) ?? { error: 'operation_not_found' };
      },
    },
  ];
  try {
    for (const tool of tools) await context.registerTool(tool, { signal: lifetime.signal });
  } catch (error) {
    lifetime.abort();
    throw error;
  }
  return { status: 'registered' as const, dispose: () => lifetime.abort() };
}
