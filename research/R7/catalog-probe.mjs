const form = document.querySelector('#search');
const status = document.querySelector('#catalog-status');
const progress = document.createElement('output');
progress.id = 'r7-progress';
progress.textContent = 'R7 ready';
form.after(progress);

form.addEventListener('submit', () => {
  const timestamps = [];
  const operationsMs = [];
  const operations = 24;
  const started = performance.now();
  let operationStarted = started;
  let observing = true;

  const frame = timestamp => {
    if (!observing) return;
    timestamps.push(timestamp);
    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);

  const observer = new MutationObserver(() => {
    if (status.textContent !== '120 stocked parts') return;
    const now = performance.now();
    operationsMs.push(now - operationStarted);
    if (operationsMs.length < operations) {
      setTimeout(() => { operationStarted = performance.now(); form.requestSubmit(); }, 35);
      return;
    }
    observing = false;
    observer.disconnect();
    void fetch('/metrics', { method: 'POST', body: JSON.stringify({
      status: 'ready', timestamps, operations: operationsMs.length, operationsMs, operationWallMs: now - started,
    }) }).then(() => { progress.textContent = 'R7 finished'; });
  });
  observer.observe(status, { childList: true });
}, { capture: true, once: true });
