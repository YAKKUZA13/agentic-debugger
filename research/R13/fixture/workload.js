import { mat4 } from 'gl-matrix';

const canvas = document.createElement('canvas');
const gl = canvas.getContext('webgl2');
const retained = new Map();

export function paint(enabled) {
  for (let i = 0; i < 10; i++) {
    new DOMPoint(i);
    if (enabled) new DOMPoint(-i);
  }
}

export function pixels(bytes) {
  gl.readPixels(0, 0, 1, 1, 0, 0, bytes);
}

export function compose(out, left, right) {
  mat4.multiply(out, left, right);
  mat4.multiply(out, left, right);
}

export function remember(key, value) {
  retained.set(key, value);
}

export function healthy(telemetry) {
  telemetry.readPixels();
}
