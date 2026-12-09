import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { createDocumentTracker } from '../src/documents.mjs';

const token = '11111111-2222-4333-8444-555555555555';
const documentA = `document-${'a'.repeat(32)}`;
const documentB = `document-${'b'.repeat(32)}`;
const oldRows = { start: 5, end: 100, entries: { longtask: [{ start: 10, duration: 85 }] }, dropped: {} };

class BrowserEvents extends EventEmitter {
  async send(method, params) {
    switch (method) {
      case 'Page.enable':
      case 'Page.removeScriptToEvaluateOnNewDocument': return {};
      case 'Page.getFrameTree': return { frameTree: { frame: { id: 'main' } } };
      case 'Runtime.addBinding': this.binding = params; return {};
      case 'Page.addScriptToEvaluateOnNewDocument': return { identifier: 'installed-script' };
      case 'Page.createIsolatedWorld':
        this.context(1, 'main-unique-id');
        return { executionContextId: 1 };
      case 'Runtime.evaluate':
        assert.equal(params.uniqueContextId, 'main-unique-id');
        return { result: { value: {} } };
      default: throw new Error(`Unexpected CDP method ${method}`);
    }
  }

  context(id, uniqueId, frameId = 'main') {
    this.emit('Runtime.executionContextCreated', {
      context: { id, uniqueId, name: this.binding.executionContextName, auxData: { frameId } },
    });
  }

  observe(executionContextId, kind, documentId, state) {
    this.emit('Runtime.bindingCalled', { name: this.binding.name, executionContextId,
      payload: JSON.stringify({ captureKey: `__agenticCapture_${token}`, kind, documentId, state }) });
  }
}

test('a late observer flush can resolve to its retired document', async () => {
  const cdp = new BrowserEvents();
  const tracker = await createDocumentTracker(cdp);
  const capture = tracker.capture(token, true, 500);
  await capture.start();
  cdp.observe(1, 'open', documentA);
  cdp.emit('Runtime.executionContextsCleared');
  cdp.emit('Page.frameNavigated', { frame: { id: 'main' }, type: 'Navigation' });
  cdp.context(2, 'replacement-unique-id');
  cdp.observe(2, 'open', documentB);
  cdp.observe(1, 'close', documentA, oldRows);
  const { segments } = await capture.stop();
  assert.deepEqual(segments.map(segment => [segment.documentId, segment.state]), [[documentA, oldRows], [documentB, undefined]]);
});

test('a reused numeric CDP context cannot fill an earlier document segment', async () => {
  const cdp = new BrowserEvents();
  const tracker = await createDocumentTracker(cdp);
  const capture = tracker.capture(token, false, 500);
  await capture.start();
  cdp.observe(1, 'open', documentA);
  cdp.emit('Runtime.executionContextsCleared');
  cdp.emit('Page.frameNavigated', { frame: { id: 'main' }, type: 'Navigation' });
  cdp.context(1, 'different-context-unique-id');
  cdp.observe(1, 'open', documentB);
  cdp.observe(1, 'close', documentA, oldRows);
  const { segments } = await capture.stop();
  assert.deepEqual(segments.map(segment => [segment.documentId, segment.state]), [[documentA, undefined], [documentB, undefined]]);
});

test('frame capture retains its same-document token and records a BFCache coverage gap', async () => {
  const cdp = new BrowserEvents();
  const tracker = await createDocumentTracker(cdp);
  const capture = tracker.capture(token, false, 500, 'run-fixture', { maxIntervals: 2 });
  await capture.start();
  cdp.observe(1, 'open', documentA);
  cdp.emit('Page.navigatedWithinDocument', { frameId: 'main' });
  cdp.emit('Page.frameNavigated', { frame: { id: 'child', parentId: 'main' }, type: 'Navigation' });
  cdp.context(2, 'child-context', 'child');
  cdp.observe(2, 'open', documentB);
  cdp.observe(2, 'close', documentB, oldRows);
  assert.equal(await capture.endFrames(), false); // The fake world did not acknowledge the phase boundary.
  cdp.emit('Page.frameNavigated', { frame: { id: 'main' }, type: 'BackForwardCacheRestore' });
  const result = await capture.stop();
  assert.deepEqual(result.segments.map(item => item.documentId), [documentA]);
  assert.ok(result.gaps.some(reason => reason.includes('BFCache')));
  assert.ok(result.gaps.some(reason => reason.includes('boundary')));
});
