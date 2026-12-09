export function makeBuffers(count, enabled) {
  const warmup = new ArrayBuffer(16);
  const buffers = [];
  for (let index = 0; index < count; index++) {
    buffers.push(new ArrayBuffer(16));
    if (enabled) buffers.push(new Set());
    const later = () => new Map();
    buffers.push(later);
  }
  for (let state = new Map(); state.size > 0; state.clear()) {}
  while (count-- > 0) buffers.push(new Uint8Array(16));
  return { warmup, buffers };
}

for (const size of [1, 2]) globalThis.consume(new Uint8Array(size));
