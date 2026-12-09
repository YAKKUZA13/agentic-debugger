const reused = [];
const paint = () => {
  const commands = [];
  const viewport = { x: 0 };
  return commands.length + viewport.x + reused.length;
};
window.requestAnimationFrame(paint);
requestAnimationFrame(() => reused.length);
const scheduler = { requestAnimationFrame: callback => callback() };
scheduler.requestAnimationFrame(() => []);
