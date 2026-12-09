# Research in the standalone project

Data collection and the snapshot format belong to the recorder. Tool discovery and transport belong to adapters. The same captured observation can be replayed through a developer panel and an agent interface.

## Portability experiment

The catalog uses a normal HTTP search. Its development harness can delay the server response or run synchronous work in the rendering path. Both experiments produce the same count of results for the same query. Verification measures the application spans and a browser long task in the rendering case.

The [operation report adapter](../examples/operation-report.mjs) maps duration, input latency, transport bytes and long tasks into the recorder. It preserves the originating operation ID alongside the playback ID. An isolated npm installation exercises the adapter on synthetic completed Worker, cancelled Worker and synchronous operations.

## Adding an experiment

1. Pick a flow users already understand and define one intervention with a control that preserves the flow's output.
2. Record the app revision, browser, scenario, snapshot version and ground-truth observation. Give the analyst a case ID and matching snapshots without the intervention label.
3. Keep the report fields, actions and data identical when comparing transports. Track response bytes and media separately from model usage. A deterministic rule is a useful control when the fault has a known numeric signature.
4. Report classes and models covered, failures in the denominator, and which claims depend on the specific fixture or browser. Keep raw results in a private local output directory. Commit synthetic inputs and anonymized findings.

Initial research questions include whether app-level spans can distinguish network, state updates and rendering on common component frameworks, and how much browser telemetry is useful before the extra context increases diagnosis cost. Use the same recorder on future real app consumers and keep framework glue outside the portable core.

## MCP server pilots

The [A7 report](implementation/A7.md) records a deterministic C/D offline ablation, cached Linux MCPFS reads, native Perfetto import at two synthetic trace sizes, and a matched source ablation on one recorded WebMCP catalog run.

[AD-36](implementation/0.3/AD-36.md) compares CodeQL, ESLint and the TypeScript Compiler API on the same two performance rules. It records controlled matches, scan costs and the location data needed for later runtime correlation.

[AD-37 and AD-38](implementation/0.3/AD-37-38.md) document nine static performance heuristics and their opt-in correlation with measured CPU hot paths.
