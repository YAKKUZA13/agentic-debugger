const panel = document.createElement('section');
const sidebar = document.createElement('aside');
export function measure() {
  panel.style.height = '20px';
  const height = panel.offsetHeight;
  sidebar.className = 'open';
  const bounds = sidebar.getBoundingClientRect();
  panel.className = 'visible';
  const width = sidebar.offsetWidth;
  const before = panel.clientWidth;
  panel.classList.add('wide');
  return { height, bounds, width, before };
}
function onResize() {}
function onScroll() {}
function onClose() {}
panel.addEventListener('resize', onResize);
panel.addEventListener('scroll', onScroll, true);
panel.addEventListener('close', onClose, { once: true });
sidebar.addEventListener('resize', onResize);
sidebar.removeEventListener('resize', onResize);
