import { randomUUID } from 'node:crypto';
import { rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { DebuggerError } from './errors.mjs';
import { graphicsSchema, workersSchema } from './graphics-worker.mjs';

export const pageLimits = Object.freeze({ domRows: 100, domNodes: 4096, imageWidth: 800, imageHeight: 600, imageBytes: 512 * 1024 });
export const pageView = z.enum(['dom', 'summary', 'screenshot', 'workers', 'graphics']);
const availability = z.strictObject({
  status: z.enum(['unavailable', 'disabled', 'requires-session', 'available']),
  code: z.enum(['DEPENDENCY_MISSING', 'UNSUPPORTED_CAPABILITY', 'SESSION_NOT_FOUND']).optional(),
});
export const pageCapabilitiesSchema = z.strictObject({
  summary: availability, dom: availability, screenshot: availability,
  screenshotOrigins: z.array(z.string()), limits: z.record(z.string(), z.int().positive()),
});

export function pageCapabilities(config, browser, session) {
  const screenshotOrigins = config.screenshotOrigins ?? [];
  const status = config.readOnly ? { status: 'unavailable', code: 'UNSUPPORTED_CAPABILITY' }
    : browser.chrome.status !== 'available' || browser.devtools.status !== 'available' ? { status: 'unavailable', code: 'DEPENDENCY_MISSING' }
      : session ? { status: 'available' } : { status: 'requires-session', code: 'SESSION_NOT_FOUND' };
  return {
    summary: status, dom: status,
    screenshot: !screenshotOrigins.length || (session && !screenshotOrigins.includes(session.origin))
      ? { status: 'disabled', code: 'UNSUPPORTED_CAPABILITY' } : status,
    screenshotOrigins, limits: pageLimits,
  };
}

export function upstreamPageId(result, url) {
  const pages = result?.structuredContent?.pages;
  const entry = Array.isArray(pages) && pages.length === 1 ? pages[0] : undefined;
  if (!Number.isSafeInteger(entry?.id) || entry.id < 0 || entry.url !== url) {
    throw new DebuggerError('INCOMPATIBLE_BACKEND');
  }
  return entry.id;
}

export const documentIdentitySchema = z.strictObject({
  documentId: z.string().regex(/^document-[0-9a-f]{32}$/), navigationEpoch: z.int().nonnegative(),
});
// Standard tags only. Custom tags and arbitrary attributes can embed private identifiers.
const structuralTags = 'a article aside button canvas details dialog div fieldset figure footer form h1 h2 h3 h4 h5 h6 header img input label li main nav ol option p section select span summary table tbody td textarea th thead tr ul video'.split(' ');
const inputTypes = 'button checkbox color date datetime-local email file hidden image month number password radio range reset search submit tel text time url week'.split(' ');
const domRow = z.strictObject({
  tag: z.enum([...structuralTags, 'other']),
  type: z.enum(inputTypes).optional(),
  css: z.string().max(80).regex(/^body(?: > :nth-child\([1-9][0-9]{0,2}\)){1,3}$/).optional(),
});
const domData = z.strictObject({ rows: z.array(domRow).max(pageLimits.domRows), capped: z.enum(['rows', 'nodes']).nullable() });
const screenshot = z.strictObject({
  path: z.string().max(160), mimeType: z.literal('image/jpeg'), bytes: z.int().positive().max(pageLimits.imageBytes),
  width: z.int().positive().max(pageLimits.imageWidth), height: z.int().positive().max(pageLimits.imageHeight),
});
export const pageResultSchema = z.strictObject({
  ...documentIdentitySchema.shape, url: z.string().max(256).optional(),
  rows: domData.shape.rows.optional(), limit: z.literal(pageLimits.domRows).optional(),
  truncated: z.boolean().optional(), reason: z.string().max(256).optional(),
  estimatedCount: z.int().nonnegative().optional(), nextCursor: z.string().max(512).optional(),
  screenshot: screenshot.optional(), workers: workersSchema.optional(), graphics: graphicsSchema.optional(),
});

// This fixed function runs in the main document's isolated CDP world.
export function readDom({ tags, inputTypes, maxRows, maxNodes }) {
  const rows = [];
  if (!document.body) return { rows, capped: null };
  const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_ELEMENT);
  let visited = 0;
  let element;
  while ((element = walk.nextNode())) {
    if (++visited > maxNodes) return { rows, capped: 'nodes' };
    if (!element.matches('h1,h2,h3,h4,h5,h6,main,form,label,button,a,input,textarea,select,dialog,[role],[data-testid]')) continue;
    if (rows.length === maxRows) return { rows, capped: 'rows' };
    const tag = tags.includes(element.localName) ? element.localName : 'other';
    const path = [];
    let node = element;
    while (node !== document.body && path.length < 3) {
      let ordinal = 1;
      for (let sibling = node.previousElementSibling; sibling && ordinal < 100; sibling = sibling.previousElementSibling) ordinal++;
      if (ordinal === 100) break;
      path.unshift(`:nth-child(${ordinal})`);
      node = node.parentElement;
    }
    const type = tag === 'input' && inputTypes.includes(element.type) ? element.type : undefined;
    rows.push({ tag, ...(type && { type }), ...(node === document.body && { css: ['body', ...path].join(' > ') }) });
  }
  return { rows, capped: null };
}

export async function domSnapshot(evaluate) {
  const result = domData.safeParse(await evaluate(readDom, {
    tags: structuralTags, inputTypes, maxRows: pageLimits.domRows, maxNodes: pageLimits.domNodes,
  }));
  if (!result.success) throw new DebuggerError('INCOMPATIBLE_BACKEND');
  const { rows, capped } = result.data;
  return { rows, limit: pageLimits.domRows, ...(capped && {
    truncated: true, reason: capped === 'rows' ? 'Snapshot row limit reached.' : 'DOM scan limit reached.',
  }) };
}

export async function capturePageImage(send) {
  const { cssVisualViewport: viewport } = await send('Page.getLayoutMetrics') ?? {};
  if (!viewport || !['pageX', 'pageY', 'clientWidth', 'clientHeight'].every(key => Number.isFinite(viewport[key]))) {
    throw new DebuggerError('INCOMPATIBLE_BACKEND');
  }
  const width = Math.min(pageLimits.imageWidth, Math.floor(viewport.clientWidth));
  const height = Math.min(pageLimits.imageHeight, Math.floor(viewport.clientHeight));
  if (width < 1 || height < 1) throw new DebuggerError('UNSUPPORTED_CAPABILITY');
  const { data } = await send('Page.captureScreenshot', { format: 'jpeg', quality: 60, fromSurface: true, captureBeyondViewport: false,
    clip: { x: viewport.pageX, y: viewport.pageY, width, height, scale: 1 } }) ?? {};
  if (typeof data !== 'string' || !data.length) throw new DebuggerError('INCOMPATIBLE_BACKEND');
  if (data.length > 4 * Math.ceil(pageLimits.imageBytes / 3)) throw new DebuggerError('LIMIT_EXCEEDED');
  const buffer = Buffer.from(data, 'base64');
  if (buffer.length > pageLimits.imageBytes) throw new DebuggerError('LIMIT_EXCEEDED');
  if (buffer.toString('base64') !== data || buffer.length < 4 || buffer.readUInt16BE() !== 0xffd8 || buffer.readUInt16BE(buffer.length - 2) !== 0xffd9) {
    throw new DebuggerError('INCOMPATIBLE_BACKEND');
  }
  return { buffer, width, height };
}

export async function savePageImage(profile, { buffer, width, height }, verifyCurrent) {
  const temporary = join(profile, `page-screenshot-${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, buffer, { flag: 'wx', mode: 0o600 });
    verifyCurrent();
    await rename(temporary, join(profile, 'page-screenshot.jpg'));
  } finally { await rm(temporary, { force: true }); }
  return { mimeType: 'image/jpeg', bytes: buffer.length, width, height };
}
