import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { decodedMappings, encodedMappings, originalPositionFor, TraceMap } from '@jridgewell/trace-mapping';
import { readBoundedFile, staticSourcePath } from '../static-index.mjs';
import { hashBytes } from './index.mjs';

const maxBytes = 1024 * 1024;
const pathPattern = /^[A-Za-z0-9._/-]{1,512}$/;
const privatePath = /(?:password|private[-_.]?key|credential|secret|cookie|auth[-_.]?token|api[-_.]?key|\.env)(?:[._/-]|$)/i;
const reservedSegment = /^(?:aux|con|nul|prn|com[0-9]|lpt[0-9])(?:\.|$)/i;

function safePath(value, { parents = false, empty = false } = {}) {
  if (value === '' && empty) return true;
  return typeof value === 'string' && pathPattern.test(value) && !value.startsWith('/') && !privatePath.test(value) &&
    value.split('/').every(part => part && (parents && (part === '.' || part === '..') ||
      part !== '.' && part !== '..' && !part.endsWith('.') && !reservedSegment.test(part)));
}

function inWorkspace(root, target) {
  const suffix = relative(root, target);
  return suffix && suffix !== '..' && !suffix.startsWith(`..${sep}`) && !isAbsolute(suffix);
}

async function safeStat(root, target) {
  if (!inWorkspace(root, target)) return undefined;
  const segments = relative(root, target).split(sep);
  let node = root;
  for (const [index, segment] of segments.entries()) {
    node = join(node, segment);
    const stat = await lstat(node);
    if (stat.isSymbolicLink()) return undefined;
    if (index === segments.length - 1) return stat.isFile() && stat.nlink === 1 ? stat : undefined;
    if (!stat.isDirectory()) return undefined;
  }
  return undefined;
}

async function readMap(root, path) {
  const expected = await safeStat(root, path);
  if (!expected || expected.size < 1 || expected.size > maxBytes) return undefined;
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const actual = await file.stat();
    if (actual.ino !== expected.ino || actual.dev !== expected.dev || actual.nlink !== 1 ||
        actual.size !== expected.size || !actual.isFile() || await realpath(path) !== path) return undefined;
    const data = Buffer.alloc(actual.size + 1);
    const { bytesRead } = await file.read(data, 0, data.length, 0);
    return bytesRead === actual.size ? data.subarray(0, bytesRead) : undefined;
  } finally {
    await file.close();
  }
}

function positionExists(bytes, line, column) {
  const text = bytes.toString('utf8');
  const newline = /\r\n|[\r\n\u2028\u2029]/g;
  let start = 0;
  for (let current = 1; current < line; current++) {
    if (!newline.exec(text)) return false;
    start = newline.lastIndex;
  }
  return start + column <= (newline.exec(text)?.index ?? text.length);
}

const compare = (a, b) => a.line - b.line || a.column - b.column;
const offsetPoint = (offset, point) => ({
  line: offset.line + point.line, column: point.column + (point.line === 0 ? offset.column : 0),
});

function invalidMap(status = 'unmapped') {
  throw Object.assign(new Error('Source map is invalid or unsupported'), { mapStatus: status });
}

function compileMap(map, generatedPath, checked, depth = 0) {
  if (map?.version !== 3 || depth > 8 ||
      map.file !== undefined && (!safePath(map.file) || basename(map.file) !== basename(generatedPath))) invalidMap();
  if ('sections' in map) {
    if (!checked || !Array.isArray(map.sections) || map.sections.length > 256 || 'mappings' in map) invalidMap();
    const sections = [];
    let last;
    let previous;
    for (const section of map.sections) {
      const offset = section?.offset;
      if (section && 'url' in section) invalidMap('denied');
      if (!Number.isSafeInteger(offset?.line) || offset.line < 0 || offset.line > maxBytes ||
          !Number.isSafeInteger(offset.column) || offset.column < 0 || offset.column > maxBytes) invalidMap();
      if (previous && compare(previous, offset) >= 0 || last && compare(last, offset) >= 0) invalidMap('ambiguous');
      const child = compileMap(section.map, generatedPath, checked, depth + 1);
      sections.push({ offset, child });
      previous = offset;
      last = child.last ? offsetPoint(offset, child.last) : offset;
    }
    return { sections, last };
  }
  if (!Array.isArray(map.sources) || map.sources.length > 10_000 ||
      !Array.isArray(map.names) || map.names.length > 40_000 || map.names.some(name => typeof name !== 'string' || name.length > 512) ||
      typeof map.mappings !== 'string' || !/^[A-Za-z0-9+/,;]*$/.test(map.mappings)) invalidMap();
  if (checked && map.sourcesContent != null && (!Array.isArray(map.sourcesContent) ||
      map.sourcesContent.length !== map.sources.length || map.sourcesContent.some(value => value !== null && typeof value !== 'string'))) invalidMap();
  const sourceRoot = map.sourceRoot ?? '';
  if (!safePath(sourceRoot, { parents: true, empty: true }) ||
      map.sources.some(source => !safePath(source, { parents: true }))) invalidMap('denied');
  // Keep source names literal during decoding. The workspace policy resolves the selected name below.
  const tracer = new TraceMap({ version: 3, names: map.names, sources: map.sources, mappings: map.mappings });
  const lines = checked ? decodedMappings(tracer) : undefined;
  let last;
  if (lines) {
    const encoded = encodedMappings(new TraceMap({ version: 3, names: map.names, sources: map.sources, mappings: lines }));
    if (encoded !== map.mappings) invalidMap();
    for (const [line, segments] of lines.entries()) {
      for (const segment of segments) {
        const [column, source, originalLine, originalColumn, name] = segment;
        if (column < 0 || segment.length !== 1 && ((segment.length !== 4 && segment.length !== 5) ||
            source < 0 || source >= map.sources.length || originalLine < 0 || originalColumn < 0 ||
            segment.length === 5 && (name < 0 || name >= map.names.length))) invalidMap();
      }
      if (segments.length) last = { line, column: segments.at(-1)[0] };
    }
  }
  return { tracer, sourceRoot, sourcesContent: map.sourcesContent, last };
}

function mappingAt(compiled, line, column, requireExact) {
  if (compiled.sections) {
    const section = compiled.sections.findLast(({ offset }) => compare(offset, { line: line - 1, column }) <= 0);
    if (!section) return {};
    return mappingAt(section.child, line - section.offset.line,
      column - (line - 1 === section.offset.line ? section.offset.column : 0), requireExact);
  }
  const exact = requireExact ? (decodedMappings(compiled.tracer)[line - 1] ?? [])
    .filter(segment => segment[0] === column) : undefined;
  if (exact?.length > 1) return { ambiguous: true };
  if (exact && (exact.length !== 1 || exact[0].length < 4)) return {};
  return { original: originalPositionFor(compiled.tracer, { line, column }), sourceRoot: compiled.sourceRoot,
    embedded: exact && Array.isArray(compiled.sourcesContent) ? compiled.sourcesContent[exact[0][1]] : undefined, hasEmbedded: compiled.sourcesContent != null };
}

async function cached(cache, key, read) {
  if (!cache) return read();
  if (!cache.has(key)) {
    if (cache.size >= 8) cache.delete(cache.keys().next().value);
    cache.set(key, await read());
  }
  return cache.get(key);
}

/** Source map positions use one-based lines and zero-based columns. */
export async function resolveOriginalLocation(workspace, data, { expectedMapSha256, checked } = {}) {
  const { generatedPath, generatedLine, generatedColumn } = data ?? {};
  const validPosition = Number.isSafeInteger(generatedLine) && generatedLine >= 1 && generatedLine <= 10_000_000 &&
    Number.isSafeInteger(generatedColumn) && generatedColumn >= 0 && generatedColumn <= 10_000_000;
  const fallback = (reason, status = 'unmapped') => ({
    status: checked ? status : 'unavailable', reason,
    ...(validPosition ? { generated: { line: generatedLine, column: generatedColumn } } : {}),
  });
  if (!validPosition || !safePath(generatedPath) || !/\.(?:[cm]?js|css)$/.test(generatedPath)) {
    return fallback('No supported generated location was captured');
  }
  try {
    const configuredRoot = resolve(workspace);
    const rootStat = await lstat(configuredRoot);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return fallback('The configured source map workspace is unavailable');
    const root = await realpath(configuredRoot);
    if (checked && root !== configuredRoot) return fallback('The configured source map workspace has an indirect path', 'denied');
    const path = resolve(root, `${generatedPath}.map`);
    if (checked) {
      const generated = resolve(root, generatedPath);
      if (!await safeStat(root, generated)) return fallback('Generated file is outside the approved scope', 'denied');
      const bytes = await cached(checked.bytes, generated, () => readBoundedFile(generated, maxBytes));
      if (hashBytes(bytes) !== checked.generatedSha256) return fallback('Generated file differs from the indexed build', 'stale');
      if (!positionExists(bytes, generatedLine, generatedColumn)) return fallback('Generated position is outside the verified file');
      if (checked.direct) return {
        status: 'resolved', method: 'checked-generated-location-v1', originalSha256: checked.generatedSha256,
        generated: { line: generatedLine, column: generatedColumn },
        original: { source: generatedPath, line: generatedLine, column: generatedColumn },
      };
    }
    const compiled = await cached(checked?.maps, path, async () => {
      const data = await readMap(root, path);
      if (!data) return undefined;
      const mapSha256 = hashBytes(data);
      if (expectedMapSha256 && mapSha256 !== expectedMapSha256) return { stale: true };
      const template = JSON.parse(data.toString('utf8'));
      return { mapSha256, template: compileMap(template, generatedPath, checked) };
    });
    if (!compiled) return fallback('No bounded regular map was found in the configured workspace');
    if (compiled.stale) return fallback('The map differs from the indexed build', 'stale');
    const { mapSha256 } = compiled;
    const { original, sourceRoot, embedded, hasEmbedded, ambiguous } =
      mappingAt(compiled.template, generatedLine, generatedColumn, Boolean(expectedMapSha256));
    if (ambiguous) return fallback('Multiple exact source map segments exist', 'ambiguous');
    if (!original?.source || !Number.isSafeInteger(original.line) || original.line < 1 ||
        !Number.isSafeInteger(original.column) || original.column < 0 ||
        !safePath(original.source, { parents: true })) return fallback('No original position exists for the generated location');
    const target = resolve(dirname(path), sourceRoot, original.source);
    if (!inWorkspace(root, target)) return fallback('Original source is outside the approved workspace', 'denied');
    const source = relative(root, target).split(sep).join('/');
    if (!safePath(source) || checked && (!staticSourcePath.test(source) || !checked.sources.has(source))) {
      return fallback('Original source is outside the approved package paths', 'denied');
    }
    if (!await safeStat(root, target)) return fallback('Original source is unavailable inside the configured workspace');
    let originalSha256;
    if (expectedMapSha256) {
      const actual = await cached(checked?.bytes, target, () => readMap(root, target));
      if (checked && actual && hashBytes(actual) !== checked.sources.get(source).sha256) {
        return fallback('Original source differs from the indexed build', 'stale');
      }
      if (!actual || (!checked || hasEmbedded) &&
          (typeof embedded !== 'string' || hashBytes(embedded) !== hashBytes(actual))) {
        return fallback('Embedded and local original sources could not be matched');
      }
      if (checked && !positionExists(actual, original.line, original.column)) return fallback('Mapped position is outside the verified source');
      originalSha256 = hashBytes(actual);
    }
    return {
      status: checked ? 'resolved' : 'mapped', ...(checked && { name: original.name }), method: 'local-source-map-v3', mapSha256, ...(originalSha256 && { originalSha256 }),
      generated: { line: generatedLine, column: generatedColumn },
      original: { source, line: original.line, column: original.column },
    };
  } catch (error) {
    return fallback('The local map was missing, unreadable or invalid', error.mapStatus);
  }
}
