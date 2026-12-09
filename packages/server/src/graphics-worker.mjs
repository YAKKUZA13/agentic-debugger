import { createHash } from 'node:crypto';
import { z } from 'zod';
import { DebuggerError } from './errors.mjs';

const workerLimit = 32;
const targetScanLimit = 1024;
const deviceLimit = 8;
const targetId = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
const deviceId = z.int().min(0).max(0xffffffff);
const driverVersion = z.string().max(64).regex(/^\d+(?:\.\d+){0,7}$/);
const backends = ['vulkan', 'd3d11', 'd3d12', 'metal', 'opengl', 'gles'];

export const workersSchema = z.strictObject({
  source: z.literal('Target.getTargets'),
  scope: z.literal('same-origin-workers-with-owned-main-frame-ancestry'),
  status: z.enum(['snapshot', 'partial']),
  targets: z.array(z.string().regex(/^worker-[a-f0-9]{32}$/)).max(workerLimit),
});

export const graphicsSchema = z.strictObject({
  source: z.literal('SystemInfo.getInfo'),
  scope: z.literal('owned-browser'),
  acceleration: z.enum(['software-reported', 'unverified']),
  backend: z.enum(backends).optional(),
  devices: z.array(z.strictObject({ vendorId: deviceId, deviceId, driverVersion: driverVersion.optional() })).max(deviceLimit),
  truncated: z.boolean(),
});

export function workerInventory(response, { frameId, origin, documentId }) {
  const targets = response?.targetInfos;
  if (!Array.isArray(targets) || !targetId.safeParse(frameId).success) throw new DebuggerError('INCOMPATIBLE_BACKEND');
  const ids = new Set();
  let partial = targets.length > targetScanLimit;
  for (const target of targets.slice(0, targetScanLimit)) {
    if (target?.type !== 'worker') continue;
    try {
      const url = new URL(target.url);
      if (url.origin !== origin || !['http:', 'https:'].includes(url.protocol) || url.username || url.password) continue;
    } catch { continue; }
    if (!targetId.safeParse(target.parentFrameId).success) {
      partial = true;
      continue;
    }
    if (target.parentFrameId !== frameId) continue;
    if (!targetId.safeParse(target.targetId).success) {
      partial = true;
      continue;
    }
    const id = 'worker-' + createHash('sha256').update(JSON.stringify([documentId, target.targetId])).digest('hex').slice(0, 32);
    if (ids.size === workerLimit && !ids.has(id)) {
      partial = true;
      break;
    }
    ids.add(id);
  }
  return { source: 'Target.getTargets', scope: 'same-origin-workers-with-owned-main-frame-ancestry',
    status: partial ? 'partial' : 'snapshot', targets: [...ids].sort() };
}

export function graphicsInventory(response) {
  const gpu = response?.gpu;
  if (!Array.isArray(gpu?.devices) || !gpu.devices.length) throw new DebuggerError('INCOMPATIBLE_BACKEND');
  const devices = gpu.devices.slice(0, deviceLimit).map(device => {
    const version = driverVersion.safeParse(device?.driverVersion);
    return { vendorId: device?.vendorId, deviceId: device?.deviceId, ...(version.success && { driverVersion: version.data }) };
  });
  const renderer = typeof gpu.auxAttributes?.glRenderer === 'string' ? gpu.auxAttributes.glRenderer.slice(0, 1024) : '';
  const reportedBackend = gpu.auxAttributes?.displayType;
  const result = graphicsSchema.safeParse({
    source: 'SystemInfo.getInfo', scope: 'owned-browser',
    acceleration: /swiftshader|llvmpipe|softpipe|software rasterizer|microsoft basic render driver/i.test(renderer)
      ? 'software-reported' : 'unverified',
    ...(backends.includes(reportedBackend) && { backend: reportedBackend }),
    devices, truncated: gpu.devices.length > deviceLimit,
  });
  if (!result.success) throw new DebuggerError('INCOMPATIBLE_BACKEND');
  return result.data;
}

export function graphicsWorkerCapabilities(prerequisite) {
  const diagnostic = provenance => ({ status: prerequisite ? 'unavailable' : 'experimental', reason: prerequisite, provenance });
  const unavailable = reason => ({ status: 'unavailable', reason });
  return {
    workerInventory: diagnostic('Use debug_page view=workers on an idle owned session. CDP snapshot of same-origin dedicated Workers with main-frame ancestry only.'),
    graphicsInventory: diagnostic('Use debug_page view=graphics on an idle owned session. Browser-global configuration with no per-page or hardware attribution.'),
    workerProfiler: unavailable('Worker isolate attach and profiling are unavailable. capture=cpu covers only the main renderer.'),
    workerLifecycle: unavailable('Inventory can miss short-lived Workers. Attach, detach and termination event coverage requires a lifecycle collector.'),
    workerOtherTargets: unavailable('Shared, service, cross-origin, blob and child-frame Workers are outside the inventory policy.'),
    workerMessages: unavailable('Message timing requires approved IDs, endpoint clocks and transfer-stage evidence. No payloads are intercepted.'),
    workerHeap: unavailable('Worker heap measurements require isolate-specific HeapProfiler coverage.'),
    wasmMemory: unavailable('Wasm linear memory requires a separate application or engine counter. JS heap totals cannot supply it.'),
    gpuActivity: unavailable('Scoped compositor, raster and GPU activity capture is unavailable. Existing renderer traces cannot establish GPU utilization.'),
    gpuTimers: unavailable('GPU timings require approved timer instrumentation and verified hardware, availability and disjoint controls.'),
    webglCpu: unavailable('Per-call CPU-side WebGL timing requires a separate instrumented pass.'),
    graphicsLifecycle: unavailable('GL handle and context lifecycle require an approved bounded probe and disposal controls.'),
    nativeProcessMemory: unavailable('Native RSS requires a verified process-scoped source.'),
    vram: unavailable('VRAM requires an independent memory source. GPU timestamps and WebGL handle counts cannot supply it.'),
  };
}
