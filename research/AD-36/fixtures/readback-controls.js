export function draw(canvas, fake, pixels) {
  const twoDimensional = canvas.getContext('2d');
  twoDimensional.getImageData(0, 0, 1, 1);
  const webgl = canvas.getContext('webgl');
  webgl.readPixels(0, 0, 1, 1, webgl.RGBA, webgl.UNSIGNED_BYTE, pixels);
  fake.readPixels();
  let mutable = webgl;
  mutable.readPixels();
  webgl['readPixels'](0, 0, 1, 1, webgl.RGBA, webgl.UNSIGNED_BYTE, pixels);
}
