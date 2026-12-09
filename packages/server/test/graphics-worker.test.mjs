import assert from 'node:assert/strict';
import test from 'node:test';
import { graphicsInventory, graphicsWorkerCapabilities, workerInventory } from '../src/graphics-worker.mjs';
import { pageResultSchema } from '../src/page-diagnostics.mjs';
import { planCapture } from '../src/analysis/planner.mjs';

const identity = { documentId: 'document-' + 'a'.repeat(32), navigationEpoch: 0 };
const scope = { ...identity, frameId: 'main-frame', origin: 'http://localhost:9000' };
const worker = (targetId, extra = {}) => ({ type: 'worker', targetId, parentFrameId: scope.frameId,
  title: 'PrivateTitle', url: scope.origin + '/PrivatePath?token=PrivateQuery', ...extra });
const inventory = (...targetInfos) => workerInventory({ targetInfos }, scope);

test('Worker inventory filters ownership and suppresses raw target metadata', () => {
  const first = inventory(worker('privateTarget1'), worker('privateTarget2'), worker('privateTarget1'),
    worker('iframe', { parentFrameId: 'child-frame' }), worker('unrelated', { parentFrameId: 'other-tab' }),
    worker('external', { url: 'https://example.invalid/worker.js' }), worker('blob', { url: 'blob:' + scope.origin + '/uuid' }),
    worker('shared', { type: 'shared_worker' }), worker('service', { type: 'service_worker' }));
  assert.equal(first.status, 'snapshot');
  assert.equal(first.targets.length, 2);
  assert(!/private/i.test(JSON.stringify(first)));
  assert(pageResultSchema.safeParse({ ...identity, workers: first }).success);
  const next = inventory(worker('privateTarget2'));
  assert(first.targets.includes(next.targets[0]));
  assert.notDeepEqual(next.targets, workerInventory({ targetInfos: [worker('privateTarget2')] },
    { ...scope, documentId: 'document-' + 'b'.repeat(32) }).targets);
  assert.deepEqual(inventory().targets, []);
});

test('Worker inventory reports uncertain ancestry and bounded results', () => {
  const uncertain = inventory(worker('no-proof', { parentFrameId: undefined }));
  assert.equal(uncertain.status, 'partial');
  assert.deepEqual(uncertain.targets, []);
  const capped = inventory(...Array.from({ length: 33 }, (_, index) => worker('target-' + index)));
  assert.equal(capped.targets.length, 32);
  assert.equal(capped.status, 'partial');
  assert.throws(() => workerInventory({}, scope), { code: 'INCOMPATIBLE_BACKEND' });
});

test('Chrome graphics configuration filters software, unverified hardware and private metadata', () => {
  const report = (renderer, devices) => graphicsInventory({ gpu: {
    auxAttributes: { glRenderer: renderer, displayType: 'vulkan', glExtensions: 'PrivateExtensions' },
    devices, featureStatus: { gpu_compositing: 'enabled' },
  } });
  const software = report('ANGLE (Private renderer, SwiftShader)', [{ vendorId: 0, deviceId: 0, driverVersion: 'PrivateDriver' }]);
  assert.equal(software.acceleration, 'software-reported');
  assert.equal(software.backend, 'vulkan');
  assert.deepEqual(software.devices, [{ vendorId: 0, deviceId: 0 }]);
  const unverified = report('Discrete GPU', Array(9).fill({ vendorId: 0x10de, deviceId: 12, driverVersion: '1.2.3' }));
  assert.equal(unverified.acceleration, 'unverified');
  assert.equal(unverified.devices.length, 8);
  assert.equal(unverified.truncated, true);
  assert.equal(unverified.devices[0].driverVersion, '1.2.3');
  assert(pageResultSchema.safeParse({ ...identity, graphics: unverified }).success);
  assert(!/Private|utilization|vram|timing/i.test(JSON.stringify(software)));
  assert.throws(() => graphicsInventory({ gpu: { devices: [{}] } }), { code: 'INCOMPATIBLE_BACKEND' });
});

test('C21 Wasm oracle and planner leave unsupported measurements unavailable', () => {
  const wasm = new WebAssembly.Memory({ initial: 1, maximum: 9 });
  assert.equal(wasm.buffer.byteLength, 65536);
  for (let count = 0; count < 8; count++) wasm.grow(1);
  assert.equal(wasm.buffer.byteLength, 9 * 65536);
  const backends = graphicsWorkerCapabilities();
  for (const source of ['wasmMemory', 'nativeProcessMemory', 'vram', 'workerHeap', 'workerProfiler',
    'gpuTimers', 'graphicsLifecycle', 'workerMessages']) assert.equal(backends[source].status, 'unavailable');
  for (const [focus, view] of [['graphics', 'graphics'], ['worker', 'workers']]) {
    const plan = planCapture({ focus }, { backends });
    assert.equal(plan.unmeasurable.length, 1);
    assert.deepEqual(plan.passes, []);
    assert(plan.limitations.some(line => line.includes('view=' + view)));
  }
});
