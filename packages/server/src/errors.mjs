const messages = Object.freeze({
  METRIC_DEFINITION_UNSUPPORTED: 'Select a registered metric ID and definition version from debug_capabilities.',
  METRIC_UNIT_MISMATCH: 'Use the registered metric unit for bounds and ratio for relative changes.',
  METRIC_CPU_PROFILE_REQUIRED: 'Use the native CPU capture profile and a workload within its duration limit.',
  METRIC_FRAME_PROBE_REQUIRED: 'Enable unsampled scenario frame collection and configure the threshold when requested.',
  METRIC_PHASE_REQUIRED: 'Use a typed scenario and declare the requested workload phase.',
  METRIC_DOCUMENT_WINDOW_REQUIRED: 'Use a workload that stays within one observed document.',
  INVALID_ARGUMENT: 'The request does not match the tool contract.',
  UNSUPPORTED_CAPABILITY: 'This feature is unavailable in the current configuration.',
  DEPENDENCY_MISSING: 'A required diagnostic dependency is unavailable. Run agentic-debugger doctor.',
  INCOMPATIBLE_BACKEND: 'The installed diagnostic backend did not match the pinned contract.',
  TARGET_NOT_ALLOWED: 'The requested navigation origin is outside the configured browser policy.',
  SESSION_NOT_FOUND: 'This server does not own the requested browser session.',
  STALE_PAGE: 'The requested page or element is no longer current.',
  RUN_NOT_FOUND: 'The requested run is unavailable in this store.',
  ARTIFACT_NOT_FOUND: 'The requested artifact is unavailable in this store.',
  BUSY: 'A diagnostic job or browser session is already active. Poll its status or close the session.',
  CONFLICT: 'This request ID was already used with a different payload.',
  CIRCUIT_OPEN: 'The campaign requires explicit remediation and fresh preflight checks.',
  PRECONDITION_FAILED: 'The operation did not satisfy the registered experiment contract.',
  BUILD_IDENTITY_MISMATCH: 'The measured build failed its identity or isolation checks. Close the session and connect to an approved immutable build.',
  CRITERIA_IMMUTABLE: 'Registered criteria cannot be replaced. Register a successor to run a different experiment.',
  LIMIT_EXCEEDED: 'The request or diagnostic output exceeded a configured limit.',
  TIMEOUT: 'The diagnostic operation exceeded its deadline.',
  CANCELLED: 'The diagnostic job was cancelled.',
  BROWSER_DISCONNECTED: 'The owned browser connection was lost.',
  CAPTURE_FAILED: 'The browser capture failed. A partial run may be available in the index.',
  TRACE_IMPORT_FAILED: 'The trace could not be imported by the configured Trace Processor.',
  INSUFFICIENT_EVIDENCE: 'The saved run lacks sufficient evidence for this operation.',
  UNSAFE_ARTIFACT: 'An artifact failed its path, schema, or integrity check.',
  INTERNAL: 'The diagnostic operation failed internally.',
});

export class DebuggerError extends Error {
  constructor(code) {
    super(messages[code] ?? messages.INTERNAL);
    this.code = Object.hasOwn(messages, code) ? code : 'INTERNAL';
  }
}

export function errorEnvelope(error) {
  const code = error?.name === 'TimeoutError' ? 'TIMEOUT' : error?.name === 'AbortError' ? 'CANCELLED' : error?.code;
  const safe = new DebuggerError(code);
  return { code: safe.code, message: safe.message, retryable: false };
}
