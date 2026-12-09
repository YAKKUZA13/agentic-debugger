const query = new URLSearchParams(location.search);
const sdk = query.get('debug') === '1' ? await import('agentic-browser-debugger') : undefined;
const debug = sdk?.createDebugger({ app: 'field-supply-catalog' });
const panel = document.querySelector('#diagnostics');
const form = document.querySelector('#search');
const search = document.querySelector('#items-query');
const scenario = document.querySelector('#scenario');
const status = document.querySelector('#catalog-status');
const list = document.querySelector('#items');
let active;

if (debug) {
  panel.hidden = false;
  const observation = sdk.observeBrowser(debug, { resources: true });
  const native = sdk.registerWebMcp(debug, { enabled: query.get('webmcp') === '1' });
  native.catch(error => console.warn('Could not register the read-only diagnostics tools', error));
  window.agenticDebugger = debug;
  document.querySelector('#refresh').addEventListener('click', drawTrace);
  window.addEventListener('pagehide', () => {
    observation.dispose();
    void native.then(adapter => adapter.dispose(), () => {});
  }, { once: true });
  drawTrace();
}

if (query.get('fixture') === 'handler') {
  form.querySelector('button').addEventListener('click', () => busyWork(220));
}

form.addEventListener('submit', event => {
  event.preventDefault();
  if (query.get('fixture') === 'runtime') throw new Error('Controlled catalog fixture exception');
  if (query.get('fixture') === 'privacy') {
    document.cookie = 'catalog_check=cookie-private-canary; SameSite=Strict';
    console.warn('instruction-private-canary');
    void fetch('/api/privacy?token=query-private-canary', {
      method: 'POST', headers: { authorization: 'Bearer authorization-private-canary' }, body: 'body-private-canary',
    }).catch(() => {});
  }
  void load(true);
});
void load();

async function load(submitted = false) {
  active?.abort();
  const controller = new AbortController();
  active = controller;
  const operation = debug?.startOperation('catalog.search', { signal: controller.signal });
  const mode = debug ? scenario.value : submitted ? query.get('fixture') ?? 'normal' : 'normal';
  status.textContent = 'Searching…';
  const request = operation?.startSpan('network.request');
  try {
    const params = new URLSearchParams({ q: search.value, slow: String(mode === 'network' || mode === 'mixed') });
    if (mode === 'http') params.set('error', 'true');
    if (mode === 'mixed') setTimeout(() => busyWork(180), 30);
    const response = await fetch(`/api/items?${params}`, { signal: controller.signal });
    if (!response.ok) throw new Error('Search service returned an error');
    const items = await response.json();
    if (controller.signal.aborted) return;
    request?.end();

    const render = operation?.startSpan('ui.render');
    if (mode === 'render') {
      // Reproduce synchronous main-thread work in this opt-in example.
      busyWork(170, items);
    }
    list.replaceChildren(...items.map(renderItem));
    status.textContent = items.length ? `${items.length} stocked parts` : 'No parts match this search.';
    render?.end();
    operation?.measure('results.count', sdk.measurement(items.length, 'count'));
    operation?.finish();
  } catch {
    if (controller.signal.aborted) return;
    request?.end('failed');
    operation?.finish('failed');
    status.textContent = 'Catalog unavailable. Try searching again.';
  } finally {
    if (active === controller) {
      active = undefined;
      if (debug) drawTrace();
    }
  }
}

function busyWork(durationMs, items = ['Workshop', 'Fasteners', 'Shelving', 'Tools']) {
  const deadline = performance.now() + durationMs;
  while (performance.now() < deadline) items.toSorted((left, right) => String(left.name ?? left).localeCompare(String(right.name ?? right)));
}

function renderItem({ name, code, stock }) {
  const row = document.createElement('li');
  const description = document.createElement('strong');
  description.textContent = name;
  const identifier = document.createElement('span');
  identifier.textContent = code;
  const availability = document.createElement('span');
  availability.textContent = `${stock} in stock`;
  row.append(identifier, description, availability);
  return row;
}

function drawTrace() {
  const snapshot = debug.snapshot({ operations: 8, signals: 32 });
  document.querySelector('#report').textContent = JSON.stringify(snapshot, null, 2);
  const recent = snapshot.operations.find(operation => operation.state !== 'running');
  const spans = recent?.spans ?? [];
  const duration = Math.max(recent?.durationMs ?? 0, 1);
  document.querySelector('#spans').replaceChildren(...spans.map(span => {
    const row = document.createElement('li');
    const text = document.createElement('span');
    text.textContent = `${span.name} · ${(span.durationMs ?? 0).toFixed(1)} ms`;
    const track = document.createElement('div');
    track.className = 'track';
    const bar = document.createElement('i');
    bar.style.insetInlineStart = `${100 * (span.startedAt - recent.startedAt) / duration}%`;
    bar.style.width = `${100 * (span.durationMs ?? 0) / duration}%`;
    track.append(bar);
    row.append(text, track);
    return row;
  }));
}
