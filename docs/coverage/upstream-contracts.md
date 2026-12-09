# AD-15 upstream contracts for the 0.2 baseline

This matrix describes the runtime checks from B0 on revision (archived privately). The machine-readable matrix is [upstream-contracts.json](upstream-contracts.json). The [runtime audit](../../research/R6/audit-contracts.mjs) can regenerate per-mode discovery and call metadata locally.

Windows x64, Node 24.13.0, npm 11.6.2, Chrome 158.0.8127.108 and Chrome DevTools MCP 1.14.0 were observed. Chrome reported protocol 1.3. The audit used stdio, a separate loopback HTTP fixture, one isolated headless Chrome profile, the locked npm dependencies and the product's upstream tool restrictions. [DevTools MCP 1.14.0 release](https://github.com/ChromeDevTools/chrome-devtools-mcp/releases/tag/chrome-devtools-mcp-v1.14.0) · [Pinned configuration](https://github.com/ChromeDevTools/chrome-devtools-mcp/blob/chrome-devtools-mcp-v1.14.0/docs/configuration.md)

The product advertised 14 tools with input and output schemas. The configured upstream stdio catalog advertised 31 tools. Enabling all three diagnostic opt-ins exposed 48. Eight combinations of the memory, WebMCP and third-party flags were tested. One-variable discovery for every category identifies its observed tool delta. `take_heapsnapshot` is in the baseline catalog. The remaining 13 memory tools require `--memoryDebugging` under this pin. [Pinned tool reference](https://github.com/ChromeDevTools/chrome-devtools-mcp/blob/chrome-devtools-mcp-v1.14.0/docs/tool-reference.md)

| Category | Integration decision | Observed coverage and remaining work |
| --- | --- | --- |
| Input automation | Reuse indirectly | Keep typed replay steps and Puppeteer primitives. The upstream schemas were observed. |
| Navigation automation | Reuse indirectly | `list_pages` returned one owned target and included the local fixture marker. Redirection, route epochs and child frame lifecycle belong to AD-26. |
| Emulation | Reuse indirectly | The product sets viewport as part of scenario identity. Upstream emulation is cataloged. |
| Performance | Integrate | Short manual start and stop produced a compressed trace. Duplicate start and idle stop were text errors with `isError` absent. `performance_analyze_insight` remains discovery-only here. |
| Network | Reuse indirectly | List request shape and invalid page type checked. The product uses CDP for bounded timing evidence. Flow, cache and service worker coverage require workload controls. |
| Network mocks | Defer | Both schemas observed with opt-in. Mocking is an experimental intervention and changes cache behavior. |
| Debugging | Reuse indirectly | DOM snapshot and console list called on the fixture, with invalid page negatives. The tested product policy excludes `evaluate_script`. Screenshots, screencast, logpoints and Lighthouse need separate purpose and measurement. |
| Memory | Integrate | Captured a fixture heap, read its summary and released analyzer state through the close call. Summary on a missing file and capture with invalid page returned errors. Retaining paths, aggregation, sampling and three-snapshot workflows remain unverified here. |
| WebMCP | Defer | With browser opt-ins, an ordinary synthetic app tool was discovered and called. An unknown name returned `isError: true`. AD-19 covers schema and origin policy, lifecycle and cancellation. |
| Third-party | Defer | A debugging-annotated synthetic app tool was discovered and called through the separate backend. An unknown tool returned `isError: true`. Event-based discovery remains unverified. |
| Extensions | Out of scope | Five schemas observed with opt-in. Browser extension installation and mutation are outside diagnostic workload requirements. |
| Progressive Web Apps | Defer | Four schemas observed with opt-in. The pinned upstream restricts this category to its pipe connection. |
| WebAuthn | Out of scope | One schema observed with opt-in. Virtual authenticator mutations are outside the workload. |

The current product checks upstream `list_pages`, `performance_start_trace` and `performance_stop_trace` in `captureToolSchemas`. The positive audit results for those methods are scoped to a minimal test page. The baseline uses the same DevTools backend for `standard` and `extended`. In installed 1.14.0 source, upstream trace start uses DevTools categories, optional JS sampling and screenshots, plus a buffer size setting of 1,200,000. Product stop covers export in one 12-second call and checks compressed file length after that call returns. These observations identify resource and timeout boundaries to test in AD-08. They cannot establish why map application traces failed.

| Source | Observed scope | Work remaining |
| --- | --- | --- |
| Browser, SystemInfo and Target | Actual browser protocol schema. Browser-only `SystemInfo.getInfo` returned GPU metadata and rejected a page session call. Target info was readable on the managed page. | Hardware/renderer validation, lifecycle and worker/OOPIF controls. |
| Page and Runtime | Page frame tree, isolate ID and JS heap usage were callable. CDP ignored the extra field on `Runtime.getHeapUsage`. | Event ordering, detached contexts, clock and document semantics. Validate inputs before invoking CDP. |
| Tracing and IO | Live browser schema exposed trace, stream and buffer notifications. The refreshed `Tracing.getCategories` calls returned 0 categories on the browser target session and 289 on the subsequent page session. The first audit's page-only call had returned 0. DevTools produced an export. | Direct trace and category scope need explicit call-order and target controls, stream bounds, Perfetto import and cancellation. |
| Profiler / HeapProfiler / Memory | Commands present in the browser schema, page DOM counters callable and upstream fixture heap export succeeded. | Actual CPU and allocation profiles, GC, S0/S1/S2, retention, native and WASM scope. |
| PerformanceObserver / Network | Runtime source uses Event Timing, Long Tasks, LoAF, Resource Timing and CDP Network on the owned top-level page. | Independent entry and coverage controls, frame joins and measured overhead. |
| DOM / CSS / accessibility / debugging | Protocol definitions and upstream DOM snapshot smoke. | Source maps, layout, initiators, exact correlation and intrusive coverage controls. |
| WebGL / WebGPU / WASM | Graphics backend is discoverable through SystemInfo. | Requested timer/query semantics, hardware controls and optional known-resource probes. |
| Perfetto 59.1 | A fresh `--offline` store reports `missing`. Normal policy reports `downloadable`. | Real import and native resource measurement belong to the capture gates and baseline reproduction. |

The browser contract comes from its own `/json/protocol`. A command in that endpoint is a discovery result and can still fail or return a restricted result in an individual target. The WebMCP calls establish only basic synthetic ordinary/debugging capability on Chrome 158 with flags. The flag-gated browser behavior, legacy registration and API changes introduced in Chrome 159 or 160 require separate fixtures. [Chrome DevTools Protocol](https://chromedevtools.github.io/devtools-protocol/) · [WebMCP updates](https://developer.chrome.com/docs/ai/webmcp/updates) · [Perfetto Trace Processor](https://perfetto.dev/docs/analysis/trace-processor)
