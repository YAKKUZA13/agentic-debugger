import assert from 'node:assert/strict';

const runRef = /^run-[a-f0-9-]{36}$/;
const artifactRef = /^artifact-[a-f0-9]{64}$/;
const criteriaRef = /^criteria-[a-f0-9]{64}$/;
const has = (pattern, value) => typeof value === 'string' && pattern.test(value);
const successful = job => job.state === 'succeeded' && Boolean(job.result);

function safeJob(job) {
  return { jobId: job.jobId, state: job.state, ...(job.error?.code && { errorCode: job.error.code }) };
}

async function connected(api, input, backend, action) {
  assert(typeof input.url === 'string' && input.url.length <= 2048, 'An authorized application URL is required');
  const descriptor = (await api.call('debug_capabilities', {})).backends?.[backend];
  if (!descriptor || !['available', 'experimental'].includes(descriptor.status)) return { status: 'unavailable', backend, descriptor };
  const open = await api.job('debug_connect', { url: input.url, ...(input.revision && { revision: input.revision }) });
  const sessionId = open.result?.sessionId;
  if (!successful(open) || !sessionId) return { status: 'partial', connect: safeJob(open) };
  let answer;
  try { answer = await action(sessionId); }
  finally {
    const close = await api.job('debug_close', { sessionId }, 10000).catch(error => ({ state: 'failed', error: { code: error.code } }));
    if (answer) {
      answer.cleanup = safeJob(close);
      if (answer.status === 'complete' && !successful(close)) answer.status = 'partial';
    }
  }
  return answer;
}

async function cpuReport(api, runId) {
  assert(has(runRef, runId), 'A saved run ID is required');
  const result = await api.call('debug_query', { runId, queryId: 'cpu.topFunctions', parameters: { topK: 10 }, limit: 10 });
  return { status: result.coverageStatus === 'complete' ? 'complete' : 'partial', runId, result };
}

async function cpu(api, input) {
  if (input.runId) return cpuReport(api, input.runId);
  assert(input.scenario && typeof input.scenario === 'object', 'A typed CPU scenario is required');
  return connected(api, input, 'cdpCpu', async sessionId => {
    const capture = await api.job('debug_record', { sessionId, scenario: input.scenario, capture: 'cpu' });
    const runId = capture.result?.runIds?.[0];
    if (!successful(capture) || !runId) return { status: 'partial', runId, capture: safeJob(capture) };
    return { ...await cpuReport(api, runId), capture: safeJob(capture) };
  });
}

async function readMemory(api, artifactId, wanted) {
  assert(has(artifactRef, artifactId), 'A memory artifact ID is required');
  const result = await api.call('debug_memory', { mode: 'read', artifactId });
  assert.equal(result.kind, wanted, `Expected ${wanted} memory artifact`);
  return { status: result.status === 'complete' ? 'complete' : 'partial', artifactId, result };
}

async function capturedMemory(capture, inspect) {
  const artifactId = capture.result?.artifactId;
  if (!artifactId) return { status: 'partial', capture: safeJob(capture) };
  try { return { ...await inspect(artifactId), capture: safeJob(capture) }; }
  catch (error) { return { status: 'partial', artifactId, capture: safeJob(capture), errorCode: error.code ?? 'MCP_CONTRACT' }; }
}

async function sampling(api, input) {
  if (input.artifactId) return readMemory(api, input.artifactId, 'sampling');
  assert(input.scenario && typeof input.scenario === 'object', 'A typed allocation scenario is required');
  return connected(api, input, 'cdpMemory', async sessionId => {
    const capture = await api.job('debug_memory', { mode: 'sampling', sessionId, scenario: input.scenario,
      ...(input.samplingInterval !== undefined && { samplingInterval: input.samplingInterval }),
      ...(input.inclusion !== undefined && { inclusion: input.inclusion }) }, 180000);
    return capturedMemory(capture, artifactId => readMemory(api, artifactId, 'sampling'));
  });
}

async function threeReport(api, artifactId, matchClass) {
  const result = await readMemory(api, artifactId, 'three-snapshots');
  const stages = new Set(result.result.stages.map(stage => stage.stage));
  const comparisons = [];
  for (const [before, after] of [['S0', 'S1'], ['S1', 'S2'], ['S0', 'S2']]) {
    if (!stages.has(before) || !stages.has(after)) continue;
    const baseline = { artifactId, stage: before };
    const current = { artifactId, stage: after };
    try {
      const comparison = await api.call('debug_memory', { mode: 'compare', method: 'v8-self-size-v1',
        baseline, current, limit: 5, ...(matchClass !== undefined && { matchClass }) });
      comparisons.push(comparison);
      if (comparison.status === 'unavailable') {
        result.status = 'partial';
        result.errorCode ??= comparison.code;
      }
    } catch (error) {
      result.status = 'partial';
      result.errorCode ??= error.code ?? 'MCP_CONTRACT';
      comparisons.push({ baseline, current, status: 'unavailable', code: error.code ?? 'MCP_CONTRACT' });
    }
  }
  if (comparisons.length) result.comparisons = comparisons;
  return result;
}

async function snapshots(api, input) {
  if (input.artifactId) return threeReport(api, input.artifactId, input.matchClass);
  assert(input.load && input.cleanup, 'Typed load and inverse cleanup scenarios are required');
  return connected(api, input, 'cdpMemory', async sessionId => {
    const capture = await api.job('debug_memory', { mode: 'three-snapshots', sessionId, load: input.load, cleanup: input.cleanup,
      ...(input.prepare !== undefined && { prepare: input.prepare }),
      ...(input.readiness !== undefined && { readiness: input.readiness }),
      ...(input.postCleanup !== undefined && { postCleanup: input.postCleanup }),
      ...(input.gc !== undefined && { gc: input.gc }), ...(input.repeats !== undefined && { repeats: input.repeats }) }, 180000);
    return capturedMemory(capture, artifactId => threeReport(api, artifactId, input.matchClass));
  });
}

async function verification(api, input) {
  assert(has(criteriaRef, input.criteriaRef), 'A criteria ID registered before measurement is required');
  const { baselineRunIds, currentRunIds } = input;
  for (const items of [baselineRunIds, currentRunIds]) {
    assert(Array.isArray(items) && items.length >= 1 && items.length <= 20 && items.every(id => has(runRef, id)), 'Select 1–20 saved runs per arm');
  }
  const comparison = await api.job('debug_compare', { criteriaRef: input.criteriaRef, baselineRunIds, currentRunIds });
  const comparisonId = comparison.result?.comparisonId;
  if (!successful(comparison) || !comparisonId) return { status: 'partial', comparison: safeJob(comparison) };
  const decision = await api.job('debug_verify', { criteriaRef: input.criteriaRef, comparisonId });
  const verificationId = decision.result?.verificationId;
  if (!successful(decision) || !verificationId) return { status: 'partial', comparisonId, verification: safeJob(decision) };
  const references = { criteriaRef: input.criteriaRef, comparisonId, verificationId };
  try {
    const { verification: verdict } = await api.call('debug_inspect', { runId: baselineRunIds[0], refId: verificationId, detail: 'evidence' });
    return verdict && ['pass', 'fail', 'inconclusive'].includes(verdict.status)
      ? { status: 'complete', ...references, verdict }
      : { status: 'partial', ...references, authoritativeStatus: decision.result.verdict, errorCode: 'VERDICT_DETAILS_UNAVAILABLE' };
  } catch (error) {
    return { status: 'partial', ...references, authoritativeStatus: decision.result.verdict, errorCode: error.code ?? 'MCP_CONTRACT' };
  }
}

export const workflowNames = ['cpu-hot-path', 'allocation-pressure', 'memory-three-snapshots', 'regression-verification'];
const workflows = { 'cpu-hot-path': cpu, 'allocation-pressure': sampling, 'memory-three-snapshots': snapshots, 'regression-verification': verification };
const inputFields = {
  'cpu-hot-path': ['url', 'scenario', 'revision', 'runId'],
  'allocation-pressure': ['url', 'scenario', 'revision', 'artifactId', 'samplingInterval', 'inclusion'],
  'memory-three-snapshots': ['url', 'load', 'cleanup', 'prepare', 'readiness', 'postCleanup', 'revision', 'artifactId', 'repeats', 'gc', 'matchClass'],
  'regression-verification': ['criteriaRef', 'baselineRunIds', 'currentRunIds'],
};

export async function runWorkflow(name, input, api) {
  assert(workflowNames.includes(name) && input && !Array.isArray(input) && typeof input === 'object', 'Unknown workflow or invalid input');
  assert(Object.keys(input).every(key => inputFields[name].includes(key)), 'Unexpected workflow input field');
  const answer = await workflows[name](api, input);
  return { workflow: name, ...answer };
}
