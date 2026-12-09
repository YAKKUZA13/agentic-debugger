import { createHash } from 'node:crypto';

export const heapHash = text => createHash('sha256').update(text).digest('hex').slice(0, 32);

export function heapBinding(stage) {
  return [stage.artifactId, stage.stage, stage.sha256, stage.namespace];
}

export const scopedNodeRef = (binding, id) => `node-${heapHash(JSON.stringify([binding, id]))}`;
export const scopedClassRef = (binding, key) => `class-${heapHash(JSON.stringify([binding, key]))}`;
export const namedClassRef = (binding, name) => scopedClassRef(binding, JSON.stringify(['devtools-name', name]));
