import { z } from 'zod';
import { DebuggerError } from '../errors.mjs';
import { semanticHash } from './index.mjs';

const buildDigestSchema = z.string().regex(/^[a-f0-9]{64}$/);
export const buildIdSchema = z.string().regex(/^build-[a-f0-9]{64}$/);
export const buildDescriptorSchema = z.strictObject({
  revision: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/),
  worktreeSha256: buildDigestSchema.optional(),
  assetManifestSha256: buildDigestSchema,
  sourceMapSha256: buildDigestSchema.optional(),
  staticIndexSha256: buildDigestSchema.optional(),
});
const buildPinSchema = z.strictObject({
  buildId: buildIdSchema, origin: z.string().max(512).refine(value => {
    try {
      const url = new URL(value);
      return ['http:', 'https:'].includes(url.protocol) && url.origin === value;
    } catch { return false; }
  }), descriptor: buildDescriptorSchema,
}).refine(({ buildId, origin, descriptor }) => buildId === identifyBuild(origin, descriptor).buildId);

export const buildBindingSchema = z.strictObject({
  pin: buildPinSchema,
  start: buildIdSchema.optional(),
  end: buildIdSchema.optional(),
  mismatch: z.literal(true).optional(),
}).refine(({ start, end }) => !end || Boolean(start));

export function identifyBuild(origin, descriptor) {
  descriptor = buildDescriptorSchema.parse(descriptor);
  return { buildId: 'build-' + semanticHash(['owner-http-build-v1', origin, descriptor]), origin, descriptor };
}

export function buildTrust(binding) {
  if (!binding?.pin) return 'unverified';
  const { pin, start, end } = binding;
  if (binding.mismatch || (start && start !== pin.buildId) || (end && end !== pin.buildId)) return 'mismatch';
  return start && end ? 'verified' : 'unverified';
}

export function assertSessionBuild(session, scenario, revision) {
  const pin = session.buildPin;
  if (pin && (revision !== pin.descriptor.revision || new URL(scenario.startUrl).origin !== pin.origin ||
      scenario.reset.cache !== 'cold' || scenario.steps.some(step => ['reload', 'navigate'].includes(step.action)))) {
    throw new DebuggerError('BUILD_IDENTITY_MISMATCH');
  }
}

// The owner-approved HTTP deployment attests its current identity on the document and
// executable responses. This monitor carries forward any conflicting observation.
export function watchBuild(pin, page, cdp) {
  let documentSeen = false;
  let mismatch = false;
  let streaming = false;
  let measuring = false;
  const pending = new Map();
  const executable = request => ['document', 'script', 'worker', 'sharedworker'].includes(request.resourceType());
  function stream() { streaming = true; }
  cdp.on('Network.webSocketCreated', stream);
  cdp.on('Network.eventSourceMessageReceived', stream);
  cdp.on('Page.frameNavigated', () => { if (measuring) mismatch = true; });
  page.on('frameattached', () => { mismatch = true; });
  page.on('workercreated', () => { mismatch = true; });

  page.on('request', request => {
    if (!executable(request)) return;
    if (pending.size >= 256 || (measuring && request.isNavigationRequest())) mismatch = true;
    else pending.set(request, false);
  });
  page.on('requestfailed', request => {
    if (pending.delete(request)) mismatch = true;
  });
  page.on('requestfinished', request => {
    if (pending.has(request) && !pending.get(request)) mismatch = true;
    pending.delete(request);
  });
  page.on('response', response => {
    const request = response.request();
    const tracked = pending.has(request);
    const attestation = response.headers()['x-agentic-build-id'];
    if (!tracked) {
      if (attestation && attestation !== pin.buildId && response.url().startsWith(pin.origin + '/')) mismatch = true;
      return;
    }
    try {
      if (new URL(response.url()).origin !== pin.origin || response.fromCache() ||
          response.fromServiceWorker() || response.status() < 200 || response.status() >= 300 ||
          attestation !== pin.buildId) {
        mismatch = true;
      } else {
        pending.set(request, true);
        if (request.isNavigationRequest() && request.frame() === page.mainFrame()) documentSeen = true;
      }
    } catch { mismatch = true; }
  });

  function assertCurrent() {
    if (!documentSeen || mismatch || streaming || pending.size || page.frames().length !== 1 ||
        new URL(page.url()).origin !== pin.origin) throw new DebuggerError('BUILD_IDENTITY_MISMATCH');
    return pin.buildId;
  }
  return {
    reset() {
      if (mismatch || streaming || pending.size) throw new DebuggerError('BUILD_IDENTITY_MISMATCH');
      documentSeen = false;
      measuring = false;
    },
    assertCurrent,
    begin() {
      const start = assertCurrent();
      measuring = true;
      return start;
    },
    end() {
      measuring = false;
      return assertCurrent();
    },
  };
}

export function seriesBuild(arm) {
  const pins = arm.map(({ manifest }) => manifest.buildBinding);
  const pin = pins[0]?.pin;
  if (!pin || !pins.every(item => buildTrust(item) === 'verified' && item.pin.buildId === pin.buildId)) return null;
  return { buildId: pin.buildId, revision: pin.descriptor.revision };
}
