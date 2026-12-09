#!/usr/bin/env node

import { writeFile } from 'node:fs/promises';
import { homedir, platform, arch } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { pageCapabilities } from './page-diagnostics.mjs';
import { browserCapabilities, browserBinaryPaths } from './browser.mjs';
import { perfettoPreflight } from './perfetto.mjs';
import { parseAppApproval } from './application-diagnostics.mjs';
import { DebuggerError, errorEnvelope } from './errors.mjs';
import { serve } from './mcp.mjs';
import { loadStaticIndex } from './static-index.mjs';
import { cliPath, inspectStore, installedSkills, localMcpProbe, pinnedDependencies } from './host-preflight.mjs';
import { parityRunnerSchema } from './parity-attestation.mjs';
import { heapOwnerApproval } from './memory-contract.mjs';
import { version } from './version.mjs';

interface Config {
  storeDir: string;
  chromePath?: string;
  perfettoPath?: string;
  sourceMapDir?: string;
  staticIndex?: Awaited<ReturnType<typeof loadStaticIndex>>;
  headless: boolean;
  offline: boolean;
  readOnly: boolean;
  largeHeapAnalysis: boolean;
  allowRaw: boolean;
  heapOwnerNames: string[];
  allowOrigins: string[];
  screenshotOrigins: string[];
  buildIdentityOrigins?: string[];
  webmcp: boolean;
  parityRunners: { authority: string; publicKey: string }[];
  appDiagnosticApprovals: ReturnType<typeof parseAppApproval>[];
}

const usage = `Agentic Debugger ${version}

Usage
  agentic-debugger [options]                MCP stdio server
  agentic-debugger doctor [--probe-mcp] [options]
                                            Report prerequisites and optionally probe local stdio
  agentic-debugger skills                   Report installed workflow paths and version
  agentic-debugger static-index --static-root <path> --static-revision <id> --static-origin <origin>
                                            Analyze an owner-selected source tree to JSON on stdout

Options
  --store-dir <path>         Owner-selected diagnostic storage
  --large-heap-analysis     Opt in to 64 MiB inputs for V8 aggregate heap queries
  --chrome-path <path>       Compatible local Chrome executable
  --perfetto-path <path>     Compatible native Trace Processor executable
  --source-map-dir <path>    Resolve verified local source maps during inspection
  --static-index <path>      Enable static CPU correlation with this local index
  --static-web-root <path>   Map URL paths below this project-relative directory
  --static-output <path>     Write a new UTF-8 index file instead of stdout
  --experimental-webmcp     Enable Chrome's experimental read-only WebMCP inputs
  --allow-app-diagnostic <origin>#<category>:<name>
                            Authorize one exact main-frame diagnostic read (repeatable)
  --trust-parity-runner <authority>:<ed25519-public-key-hex>
                            Authorize a parity artifact signer (repeatable)
  --trust-build-origin <origin>  Trust build attestations from this exact authorized origin (repeatable)
  --allow-origin <origin>   Allow an additional exact HTTP(S) origin (repeatable)
  --offline                 Disable dependency downloads and update checks
  --read-only               Read an existing store with browser/mutations disabled
  --allow-heap-name <artifactId>:<stage>:<class|edge>:<name>
                            Permit one exact heap name in owner detail (repeatable)
  --allow-page-screenshot <origin>  Permit explicit private screenshots for this exact origin (repeatable)
  --allow-raw               Permit an explicit local raw trace export
  --headless                Run isolated Chrome without a visible window (default)
  --headful                 Run a visible isolated Chrome window
  --version                 Print the package version
  --help                    Print this message
`;

function defaultStore(): string {
  if (platform() === 'win32') return join(process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'AgenticDebugger', 'store');
  if (platform() === 'darwin') return join(homedir(), 'Library', 'Caches', 'agentic-debugger', 'store');
  return join(process.env.XDG_CACHE_HOME ?? join(homedir(), '.cache'), 'agentic-debugger', 'store');
}

function origin(value: string): string {
  let url: URL;
  try { url = new URL(value); } catch { throw new DebuggerError('INVALID_ARGUMENT'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new DebuggerError('INVALID_ARGUMENT');
  }
  return url.origin;
}

async function main(): Promise<void> {
  let parsed;
  try {
    parsed = parseArgs({ allowPositionals: true, strict: true, tokens: true, options: {
      'store-dir': { type: 'string' }, 'chrome-path': { type: 'string' }, 'perfetto-path': { type: 'string' },
      'source-map-dir': { type: 'string' },
      'static-index': { type: 'string' }, 'static-root': { type: 'string' },
      'static-revision': { type: 'string' }, 'static-origin': { type: 'string' }, 'static-output': { type: 'string' },
      'static-web-root': { type: 'string' },
      'experimental-webmcp': { type: 'boolean' },
      'allow-app-diagnostic': { type: 'string', multiple: true },
      'trust-parity-runner': { type: 'string', multiple: true },
      'trust-build-origin': { type: 'string', multiple: true },
      'allow-heap-name': { type: 'string', multiple: true },
      'allow-origin': { type: 'string', multiple: true },
      'allow-page-screenshot': { type: 'string', multiple: true }, 'allow-raw': { type: 'boolean' },
      'read-only': { type: 'boolean' }, 'large-heap-analysis': { type: 'boolean' }, offline: { type: 'boolean' },
      'headless': { type: 'boolean' }, 'headful': { type: 'boolean' },
      'probe-mcp': { type: 'boolean' }, help: { type: 'boolean' }, version: { type: 'boolean' },
    } });
  } catch { throw new DebuggerError('INVALID_ARGUMENT'); }

  const { values, positionals, tokens } = parsed;
  const command = positionals[0];
  if (positionals.length > 1 || (command && !['doctor', 'skills', 'static-index'].includes(command)) || (values.headless && values.headful)) throw new DebuggerError('INVALID_ARGUMENT');
  if (values.help) return void process.stdout.write(usage);
  if (values.version) return void process.stdout.write(`${version}\n`);
  if (values['probe-mcp'] && command !== 'doctor') throw new DebuggerError('INVALID_ARGUMENT');
  if (command === 'skills') {
    if (Object.keys(values).length) throw new DebuggerError('INVALID_ARGUMENT');
    return void process.stdout.write(`${JSON.stringify(await installedSkills(), null, 2)}\n`);
  }

  const { 'static-root': staticRoot, 'static-revision': staticRevision, 'static-origin': staticOrigin,
    'static-output': staticOutput, 'static-web-root': webRoot } = values;
  if (command === 'static-index') {
    if (!staticRoot || !staticRevision || !staticOrigin || staticOutput === '' ||
        Object.keys(values).length !== 3 + Number(Boolean(staticOutput)) + Number(webRoot !== undefined)) throw new DebuggerError('INVALID_ARGUMENT');
    const { buildStaticIndex } = await import('./build-static-index.mjs');
    const index = await buildStaticIndex(staticRoot, { revision: staticRevision, origin: origin(staticOrigin), ...(webRoot !== undefined && { webRoot }) });
    const data = `${JSON.stringify(index)}\n`;
    if (staticOutput) {
      try { await writeFile(resolve(staticOutput), data, { flag: 'wx', mode: 0o600 }); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new DebuggerError('CONFLICT');
        throw new DebuggerError('UNSAFE_ARTIFACT');
      }
    } else process.stdout.write(data);
    return;
  }
  if ([staticRoot, staticRevision, staticOrigin, staticOutput, webRoot].some(value => value !== undefined) ||
      values['static-index'] === '') throw new DebuggerError('INVALID_ARGUMENT');

  const appApprovals = values['allow-app-diagnostic'] ?? [];
  if (appApprovals.length > 16 || (appApprovals.length && (!values['experimental-webmcp'] || values['read-only']))) {
    throw new DebuggerError('INVALID_ARGUMENT');
  }
  const runnerOptions = values['trust-parity-runner'] ?? [];
  if (runnerOptions.length > 8) throw new DebuggerError('INVALID_ARGUMENT');
  const parityRunners = runnerOptions.map(value => {
    const [authority, publicKey, ...extra] = value.split(':');
    const parsed = parityRunnerSchema.safeParse({ authority, publicKey });
    if (extra.length || !parsed.success) throw new DebuggerError('INVALID_ARGUMENT');
    return parsed.data;
  });
  if (new Set(parityRunners.map(runner => runner.authority)).size !== parityRunners.length) {
    throw new DebuggerError('INVALID_ARGUMENT');
  }
  const heapOwnerNames = values['allow-heap-name'] ?? [];
  if (heapOwnerNames.length > 64 || heapOwnerNames.some(entry => !heapOwnerApproval.test(entry))) {
    throw new DebuggerError('INVALID_ARGUMENT');
  }
  const screenshots = values['allow-page-screenshot'] ?? [];
  if (screenshots.length > 16 || screenshots.some(value => value.length > 256)) throw new DebuggerError('INVALID_ARGUMENT');
  const chromePath = values['chrome-path'] ?? process.env.AGENTIC_DEBUGGER_CHROME;
  const perfettoPath = values['perfetto-path'] ?? process.env.AGENTIC_DEBUGGER_PERFETTO;
  const config: Config = {
    storeDir: resolve(values['store-dir'] ?? defaultStore()),
    chromePath: chromePath ? resolve(chromePath) : undefined,
    perfettoPath: perfettoPath ? resolve(perfettoPath) : undefined,
    sourceMapDir: values['source-map-dir'] ? resolve(values['source-map-dir']) : undefined,
    staticIndex: values['static-index'] ? await loadStaticIndex(values['static-index']) : undefined,
    headless: !values.headful,
    readOnly: Boolean(values['read-only']),
    largeHeapAnalysis: Boolean(values['large-heap-analysis']),
    offline: Boolean(values.offline || values['read-only']),
    heapOwnerNames,
    allowRaw: Boolean(values['allow-raw']),
    buildIdentityOrigins: [...new Set((values['trust-build-origin'] ?? []).map(origin))],
    allowOrigins: [...new Set((values['allow-origin'] ?? []).map(origin))],
    screenshotOrigins: [...new Set(screenshots.map(origin))],
    webmcp: Boolean(values['experimental-webmcp'] && !values['read-only']),
    appDiagnosticApprovals: appApprovals.map(parseAppApproval), parityRunners,
  };

  if (command === 'doctor') {
    const [store, skills, dependencies, native] = await Promise.all([
      inspectStore(config.storeDir, config.readOnly),
      installedSkills(), pinnedDependencies(), perfettoPreflight(config),
    ]);
    const args = process.argv.slice(2);
    const localMcp = values['probe-mcp'] ? await localMcpProbe(args.filter((_, index) =>
      !tokens.some(token => token.index === index &&
        (token.kind === 'positional' || (token.kind === 'option' && token.name === 'probe-mcp'))))) : { status: 'not-run' };
    const browser = browserCapabilities(config);
    process.stdout.write(`${JSON.stringify({ version, page: pageCapabilities(config, browser), node: process.version, os: platform(), arch: arch(),
      binaries: { cli: cliPath, node: process.execPath, ...browserBinaryPaths(config), perfetto: native.path },
      backends: { ...browser, perfetto: native.backend }, pinnedPerfettoSha256: native.pinnedSha256, dependencyArchivePins: dependencies,
      skills, store: store.access, storeOwnership: store.ownership, localMcp, hostSession: { status: 'unknown' },
      policy: { headless: config.headless, offline: config.offline, readOnly: config.readOnly, allowRaw: config.allowRaw, allowOrigins: config.allowOrigins } }, null, 2)}\n`);
    if (values['probe-mcp'] && localMcp.status !== 'available') process.exitCode = 1;
    return;
  }
  await serve(config);
}

try { await main(); }
catch (error) {
  const { code, message } = errorEnvelope(error);
  process.stderr.write(`${code} ${message}\n`);
  process.exitCode = 1;
}
