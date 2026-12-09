export function render(canvas: HTMLCanvasElement, bytes: Uint8Array): void {
  const gl = canvas.getContext('webgl2');
  if (!gl) return;
  gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, bytes);
  const alias = gl;
  alias.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, bytes);
  const secondAlias = alias;
  secondAlias.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, bytes);
  {
    const gl = { readPixels() {} };
    gl.readPixels();
  }
}

export function unknownReceiver(gl: WebGL2RenderingContext, bytes: Uint8Array): void {
  gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, bytes);
}
