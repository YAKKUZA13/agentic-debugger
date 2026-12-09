import { createHash } from 'node:crypto';
import { allocationFingerprint, allocationLimits, allocationVersion } from './memory-contract.mjs';
import { DebuggerError, errorEnvelope } from './errors.mjs';

const count = number => Number.isSafeInteger(number) && number >= 0;

export function allocationError(stage, reason, code = 'CAPTURE_FAILED', details) {
  return Object.assign(new DebuggerError(code), { allocationDetail: { stage, reason, ...details } });
}

export function allocationFailure(error, args, stage, reason, artifactRefs = []) {
  const { code: safeCode } = errorEnvelope(error);
  const code = error?.code === 'ENOSPC' ? 'LIMIT_EXCEEDED' : safeCode === 'INTERNAL' ? 'CAPTURE_FAILED' : safeCode;
  const detail = error?.allocationDetail ?? { stage, reason: code === 'TIMEOUT' ? 'deadline' : code === 'CANCELLED' ? 'cancelled'
    : error?.code === 'ENOSPC' ? 'storage-space' : reason };
  const retry = artifactRefs.length ? 'offline-replay' : code === 'LIMIT_EXCEEDED' && detail.reason !== 'storage-space'
    ? 'adjust-budget-and-register' : 'explicit-new-capture';
  return { ...detail, code, retry, artifactRefs, scope: 'main-isolate', inclusion: args.inclusion,
    samplingInterval: args.samplingInterval, methodFingerprint: allocationFingerprint(args.inclusion, args.samplingInterval) };
}

export function validateAllocation(profile, maxBytes = allocationLimits.bytes) {
  const malformed = reason => allocationError('validate', reason);
  const limit = (reason, limit, observed) => allocationError('validate', reason, 'LIMIT_EXCEEDED', { limit, observed });
  if (!profile?.head) throw malformed('malformed-profile');
  if (!Array.isArray(profile.samples)) throw malformed('missing-samples');
  if (profile.samples.length > allocationLimits.samples) {
    throw limit('sample-limit', allocationLimits.samples, profile.samples.length);
  }
  const descriptors = new Map();
  const head = {};
  const stack = [{ input: profile.head, output: head, depth: 0 }];
  // Count serialized fields as they are projected, bounding copies before serializing the whole tree.
  let bytes = Buffer.byteLength('{"head":,"samples":[]}');
  const account = value => {
    bytes += Buffer.byteLength(JSON.stringify(value));
    if (bytes > maxBytes) throw limit('profile-bytes-limit', maxBytes, bytes);
  };
  while (stack.length) {
    const { input, output, depth } = stack.pop();
    const frame = input?.callFrame;
    if (!count(input?.id) || descriptors.has(input.id) || !Array.isArray(input.children) ||
      !frame || !['scriptId', 'functionName', 'url'].every(key => typeof frame[key] === 'string' && frame[key].length <= 8192) ||
      !Number.isSafeInteger(frame.lineNumber) || !Number.isSafeInteger(frame.columnNumber)) throw malformed('malformed-node');
    if (depth > allocationLimits.depth) throw limit('depth-limit', allocationLimits.depth, depth);
    const nodes = descriptors.size + 1 + stack.length + input.children.length;
    if (nodes > allocationLimits.nodes) throw limit('node-limit', allocationLimits.nodes, nodes);

    const { scriptId, functionName, url, lineNumber, columnNumber } = frame;
    Object.assign(output, { id: input.id, callFrame: { scriptId, functionName, url, lineNumber, columnNumber }, children: [] });
    if (input.selfSize !== undefined) {
      if (!count(input.selfSize)) throw malformed('malformed-node');
      output.selfSize = input.selfSize;
    }
    if (input.children.length > 1) bytes += input.children.length - 1;
    account(output);
    descriptors.set(input.id, output.callFrame);
    for (const child of input.children) {
      const entry = {};
      output.children.push(entry);
      stack.push({ input: child, output: entry, depth: depth + 1 });
    }
  }

  let sampledBytes = 0;
  const samples = profile.samples.map((sample, index) => {
    if (!sample || !count(sample.nodeId) || !count(sample.size)) throw malformed('malformed-sample');
    if (!descriptors.has(sample.nodeId)) throw malformed('unknown-sample-node');
    sampledBytes += sample.size;
    if (!count(sampledBytes)) throw malformed('invalid-sample-weight');
    const entry = { nodeId: sample.nodeId, size: sample.size };
    if (sample.ordinal !== undefined) {
      if (!count(sample.ordinal)) throw malformed('malformed-sample');
      entry.ordinal = sample.ordinal;
    }
    if (index) bytes++;
    account(entry);
    return entry;
  });
  return { profile: { head, samples }, descriptors, sampledBytes };
}

export function normalizeAllocation({ profile, descriptors, sampledBytes }, { inclusion, samplingInterval, samplingMs }, page = 0, limit = 20) {
  const sites = new Map();
  const refs = new Map();
  for (const sample of profile.samples) {
    let siteRef = refs.get(sample.nodeId);
    if (!siteRef) {
      const { scriptId, functionName, url, lineNumber, columnNumber } = descriptors.get(sample.nodeId);
      siteRef = 'site-' + createHash('sha256').update(JSON.stringify([scriptId, functionName, url, lineNumber, columnNumber]))
        .digest('hex').slice(0, 32);
      refs.set(sample.nodeId, siteRef);
    }
    const row = sites.get(siteRef) ?? { siteRef, samples: 0, sampledBytes: 0 };
    row.samples++;
    row.sampledBytes += sample.size;
    sites.set(siteRef, row);
  }
  return { inclusion, samplingInterval, samplingMs, samples: profile.samples.length, sampledBytes,
    method: allocationVersion, methodFingerprint: allocationFingerprint(inclusion, samplingInterval),
    estimator: 'sum-of-cdp-reported-per-sample-sizes', symbolization: 'unmapped',
    sites: [...sites.values()].sort((a, b) => b.sampledBytes - a.sampledBytes || a.siteRef.localeCompare(b.siteRef))
      .slice(page * limit, (page + 1) * limit),
    siteCount: sites.size };
}

export function summarizeAllocation(profile, inclusion, samplingInterval, samplingMs) {
  return normalizeAllocation(validateAllocation(profile), { inclusion, samplingInterval, samplingMs });
}
