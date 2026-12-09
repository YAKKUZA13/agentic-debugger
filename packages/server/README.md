# Agentic Debugger MCP server

Run the local development package from its npm archive with Node.js 24. Live capture uses compatible Chrome. Trace-backed analysis uses a verified Perfetto v59.1 binary.

Install the verified archive into a dedicated local npm project with `npm install --offline --ignore-scripts /absolute/path/to/agentic-debugger.tgz`. The npm cache must already contain the dependencies. From that project run `npm exec --offline -- agentic-debugger doctor --offline`. Use the absolute `binaries.node` and `binaries.cli` paths from its output in the host configuration. These paths avoid shell quoting and npm shims inside stdio transports. Add `--store-dir` to select an owner store and `--chrome-path` or `--perfetto-path` for explicitly trusted executables.

### Host setup

These configurations use the installed CLI directly. Validate Codex and OpenCode with the exact installed host version and a clean, authorized session. The native host examples are pending live verification for this candidate.

**Codex CLI**. In the approved project's Codex TOML configuration:

```toml
[mcp_servers.agentic-debugger]
command = "/absolute/path/to/node"
args = ["/absolute/path/from/doctor/cli.mjs", "--offline", "--store-dir", "/absolute/path/to/probe-store"]
```

**OpenCode**. In the approved project's OpenCode JSON configuration:

```json
{
  "mcp": {
    "agentic-debugger": {
      "type": "local",
      "command": ["/absolute/path/to/node", "/absolute/path/from/doctor/cli.mjs", "--offline", "--store-dir", "/absolute/path/to/probe-store"],
      "enabled": true
    }
  }
}
```

**Generic stdio**. Set the executable to `binaries.node` and the argument array to `[binaries.cli, "--offline", "--store-dir", "/absolute/path/to/probe-store"]`. Initialize, list tools and resources, and call `debug_capabilities` with `{}`. Qwen uses its configured harness's MCP setup.

`doctor --probe-mcp --offline --store-dir <probe-store>` starts a local stdio child and checks the actual tool schemas, resource descriptors and capability result. Use a fresh private directory for the writable probe, or pass `--read-only` with an existing store. The writable child opens and may initialize or maintain the store. Store ownership is reported when supported by Node's platform APIs. Dependency archive hashes come from the build lockfile. The Perfetto pin applies to the managed native binary. Doctor reports host-session visibility as `unknown`.

In a clean target host session, record the host version, whether it discovered `agentic-debugger`, and the outcome of one real `debug_capabilities` call. Use a dedicated store for that attempt. Match the retained audit start and finish by span ID and operation, and verify the host result against that attempt. For a job, preserve its returned job and result references and confirm the terminal state and stored result. Missing host events or ambiguous matches yield `unknown`. Keep raw host logs and stores private. The server audit retains two rotation segments of up to 4 MiB each and counts request and result bytes, idempotent replays, and elapsed request and job spans. Host token totals use the host's own records.

A host may report missing registration, denial, or approval timeout before dispatch. A dispatched job may report server `TIMEOUT`. A local MCP transport may time out or disconnect with the server outcome still unknown. On the first failure, stop and retain the stage, sanitized outcome, and any returned job or artifact reference. Resume saved work or check the known job with `debug_status` after the owner has approved the required configuration or transport correction. Use an existing request ID for a supported idempotent retry when the same server remains available. Leave host permissions under the host's approval policy.

### Installed workflows

Run `npm exec --offline -- agentic-debugger skills` to get the matching skill directory, version, and runner path. From any working directory run:

```sh
node "/absolute/runner/path/from/skills" cpu-hot-path --input input.json --store "/absolute/path/to/store" --read-only
```

The packaged skill descriptions cover `cpu-hot-path`, `allocation-pressure`, `memory-three-snapshots`, and `regression-verification`, including direct MCP calls for tool-only hosts. Read-only mode supports saved CPU and memory inputs. Verification runs offline against saved inputs after restart and needs a writable store for its comparison and decision records. Use the runner as the cross-host fallback while native skill discovery is pending.

Call `debug_connect` with the URL of an authorized local dev server, poll `debug_status` for its session ID, and define a scenario with `debug_record`. Diagnose a completed run with `debug_diagnose` and use `debug_inspect` for its evidence. Replay a saved scenario after a change with `debug_replay`, then use `debug_compare` and `debug_verify` with predeclared criteria.

Set `capture` to `cdp-full` for the experimental bounded renderer trace profile advertised under `debug_capabilities.backends.cdpTrace`. It streams a private trace, and the run manifest reports trace capture and Perfetto import separately. It collects fixed renderer categories for timing and CPU evidence. Use the same capture mode on both sides of a comparison. The `standard` and `extended` modes use DevTools tracing.

Set `capture` to `baseline` for a browser-observer-only profile. It collects bounded Event Timing, Long Tasks, network timing and runtime signals. Perfetto is inapplicable to this profile. `debug_capabilities.backends.baseline` gives availability and profile version. See the R7 workload results before using a measurement configuration for performance acceptance.

### Static performance candidates on measured hot paths

Build an index from the checkout and build artifacts that your application serves. For example, use `dist` as the web root when `/assets/app.js` is served from `dist/assets/app.js`. Omit `--static-web-root` if URL paths already start at the project root.

```sh
agentic-debugger static-index --static-root /path/to/project --static-origin http://127.0.0.1:4173 --static-revision my-build-id --static-web-root dist --static-output /path/to/perf-index.json
agentic-debugger --offline --static-index /path/to/perf-index.json --source-map-dir /path/to/project
```

Pass the same revision to `debug_connect`, then use `debug_record` with `capture: "cpu"` and at least one passing assertion. Query that run with `debug_query` and `queryId: "static.hotPaths"`. Results rank static candidates by the enclosing function's sampled self time and link back to its saved CPU observation. `staticSummary` reports the number of indexed and matched candidates and why runtime frames were excluded. The query also works in a read-only server configured with the index and matching map directory.

The opt-in requires a fresh CPU capture. Direct matches require a same-origin script with a content hash that matches the index. Mapped matches additionally require a companion flat v3 source map with an exact location segment and matching `sourcesContent`. Run assertions and comparable replay are still required to establish whether a code change helps.

Use `debug_memory` on an isolated main page for `snapshot`, `sampling` or `three-snapshots`. The three-stage mode runs typed load and cleanup scenarios in the same document. Poll the returned job, then use its artifact reference with `read`, `classes`, `instances`, `compare`, `survivors` or `retainers`. Heap capture and explicit collection are invasive. Read-only mode supports offline analysis of an existing private store. Standard results contain aggregate counters, scoped numeric node IDs or pseudonymous references. Raw JS and heap data stay in the local private store.

`observed` findings describe collected signals. `candidate` findings identify mechanisms consistent with the observations. A controlled comparison provides the support required for a causal claim. Missing source coverage appears as `partial` or `inconclusive`. Laboratory interaction latency and CPU sample shares have different meanings from field INP and precise wall time.

The server controls an isolated Chrome profile. The default navigation policy permits loopback HTTP(S) addresses and can be extended with explicit `--allow-origin` flags. Browser subresources follow Chrome's network behavior. Standard capture leaves raw traces in the local store. `debug_export` defaults to an export without raw traces or captured form values.

[Repository, development setup and measured platform coverage](https://github.com/YAKKUZA13/agentic-debugger)
