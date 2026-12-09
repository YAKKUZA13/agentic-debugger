const canvas = document.createElement('canvas');
const gl = canvas.getContext('webgl');
const alias = gl;
const bytes = new Uint8Array(4);
gl.readPixels(0, 0, 1, 1, 0, 0, bytes);
alias.readPixels(0, 0, 1, 1, 0, 0, bytes);
const telemetry = { readPixels() {} };
telemetry.readPixels();
function sample(unknown: { readPixels(): void }) {
  unknown.readPixels();
}
canvas.getContext('2d').getImageData(0, 0, 1, 1);
const forwarded = alias;
forwarded.readPixels(0, 0, 1, 1, 0, 0, bytes);
