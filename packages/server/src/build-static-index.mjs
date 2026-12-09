import { lstat, opendir, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import ts from 'typescript';
import { codepointCompare, evidenceError, hashBytes, semanticHash } from './evidence/index.mjs';
import { performanceRules } from './performance-rules.mjs';
import { comparePosition, maxIndexBytes, maxSourceBytes, readBoundedFile, sourceManifestHash, staticIdentity,
  staticIndexVersion, staticPath, staticSourcePath } from './static-index.mjs';

const ignored = new Set(['node_modules', 'coverage', 'artifacts', 'vendor']);
const mapFilePattern = /\.[cm]?js$/;
const maxInputBytes = 32 * 1024 * 1024;

export async function buildStaticIndex(directory, identity) {
  const parsed = staticIdentity.safeParse(identity);
  if (!parsed.success) throw evidenceError('INVALID_ARGUMENT', 'Static analysis requires an exact origin and a revision identifier');
  const root = resolve(directory);
  if (!(await lstat(root)).isDirectory() || await realpath(root) !== root) {
    throw evidenceError('UNSAFE_ARTIFACT', 'The static source root must be a regular directory');
  }
  if (parsed.data.webRoot) {
    const webRoot = join(root, parsed.data.webRoot);
    if (!(await lstat(webRoot)).isDirectory() || await realpath(webRoot) !== webRoot) {
      throw evidenceError('UNSAFE_ARTIFACT', 'The static web root must be a regular directory inside the source root');
    }
  }
  const skipped = { oversized: 0, syntaxErrors: 0, invalidEncoding: 0 };
  const inputs = new Map();
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  let totalBytes = 0;
  let entries = 0;

  async function walk(prefix = '') {
    const folder = resolve(root, prefix);
    if (await realpath(folder) !== folder) throw evidenceError('UNSAFE_ARTIFACT', 'The static source directory changed during scanning');
    for await (const entry of await opendir(folder)) {
      if (++entries > 50_000) throw evidenceError('LIMIT_EXCEEDED', 'The static source directory entry budget was exceeded');
      if (entry.name.startsWith('.') || ignored.has(entry.name)) continue;
      const file = prefix + entry.name;
      if (!staticPath(file)) continue;
      if (entry.isDirectory()) { await walk(file + '/'); continue; }
      if (!entry.isFile() || !staticSourcePath.test(file) || /\.d\.[cm]?ts$/.test(file)) continue;
      const filename = join(root, file);
      if ((await lstat(filename)).size > maxSourceBytes) { skipped.oversized++; continue; }
      const bytes = await readBoundedFile(filename, maxSourceBytes);
      totalBytes += bytes.length;
      if (inputs.size >= 5000 || totalBytes > maxInputBytes) throw evidenceError('LIMIT_EXCEEDED', 'The static source file or byte budget was exceeded');
      let text;
      try { text = decoder.decode(bytes); }
      catch { skipped.invalidEncoding++; continue; }
      let mapSha256;
      if (mapFilePattern.test(file)) {
        const mapPath = filename + '.map';
        const mapStat = await lstat(mapPath).catch(error => { if (error.code !== 'ENOENT') throw error; });
        if (mapStat?.isFile() && mapStat.nlink === 1 && mapStat.size <= maxSourceBytes) {
          const mapBytes = await readBoundedFile(mapPath, maxSourceBytes);
          totalBytes += mapBytes.length;
          if (totalBytes > maxInputBytes) throw evidenceError('LIMIT_EXCEEDED', 'The static source and map byte budget was exceeded');
          mapSha256 = hashBytes(mapBytes);
        }
      }
      inputs.set('/' + file, { file, text, sha256: hashBytes(bytes), ...(mapSha256 && { mapSha256 }) });
    }
  }
  await walk();

  // All compiler input comes from the bounded snapshot. Project config, plugins, and imports are never loaded.
  const names = [...inputs.keys()].sort(codepointCompare);
  const options = { allowJs: true, noResolve: true, noLib: true, noEmit: true, types: [], target: ts.ScriptTarget.Latest,
    module: ts.ModuleKind.ESNext, moduleDetection: ts.ModuleDetectionKind.Force };
  const host = {
    getSourceFile(name, languageVersion) {
      const input = inputs.get(name);
      return input && ts.createSourceFile(name, input.text, languageVersion, true);
    },
    getDefaultLibFileName: () => '', writeFile: () => {}, getCurrentDirectory: () => '/',
    getCanonicalFileName: name => name, useCaseSensitiveFileNames: () => true, getNewLine: () => '\n',
    fileExists: name => inputs.has(name), readFile: name => inputs.get(name)?.text,
  };
  const program = ts.createProgram(names, options, host);
  const checker = program.getTypeChecker();
  const files = [];
  for (const name of names) {
    const source = program.getSourceFile(name);
    const { file, sha256, mapSha256 } = inputs.get(name);
    const entry = { file, sha256, ...(mapSha256 && { mapSha256 }), functions: [], findings: [] };
    files.push(entry);
    if (program.getSyntacticDiagnostics(source).length) { skipped.syntaxErrors++; continue; }
    const position = offset => {
      const { line, character } = source.getLineAndCharacterOfPosition(offset);
      return { line: line + 1, column: character + 1 };
    };
    const span = node => ({ start: position(node.getStart(source)), end: position(node.getEnd()) });
    const { findings, functions } = performanceRules(source, checker);
    if (functions.length > 10_000 || findings.length > 10_000) throw evidenceError('LIMIT_EXCEEDED', 'A static source file exceeded the function or finding budget');
    entry.functions = functions.map(span);
    entry.findings = findings.map(({ rule, node, functionIndex }) => ({ rule, location: span(node),
      ...(functionIndex === undefined ? {} : { functionIndex }) })).sort((a, b) =>
      comparePosition(a.location.start, b.location.start) || codepointCompare(a.rule, b.rule));
  }
  const body = { schemaVersion: 1, analyzerVersion: staticIndexVersion, ...parsed.data,
    sourceManifestHash: sourceManifestHash(files), skipped, files };
  const index = { ...body, indexHash: semanticHash(body) };
  if (Buffer.byteLength(JSON.stringify(index)) + 1 > maxIndexBytes) throw evidenceError('LIMIT_EXCEEDED', 'The static index exceeded its output byte budget');
  return index;
}
