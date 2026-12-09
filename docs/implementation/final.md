# Agentic Debugger 0.2.0 acceptance report

Reviewed on 2026-12-07 on `main`, starting from (archived privately). The local candidate is `@yakkuza13/agentic-debugger@0.2.0`. It adds a stdio MCP server that connects to an authorized application, records an isolated Chrome session, derives versioned evidence, and verifies a repeated scenario against explicit criteria.

The legacy recorder sources and original terrain application P2 fixture are identical to the base revision. The two existing untracked `ad-01` scripts were verified against their starting SHA-256 values. The package uses the scoped candidate name because the unscoped npm name is occupied. [Packaging decision](../adr/001-packaging.md)

## Release artifact

The local candidate is local run output, 63,471 bytes, SHA-256 `69be797430c6a7cc5ee9fea402dae589d05fa4eb13f298d85dd486838bfe9587`. The packaged runtime includes the stdio entry point, evidence schemas, and license notices. The independent runtime audit reported zero listed advisories for the final npm lock on the review date.

The final tests include regressions for Event Timing entries with tied rounded durations, browser actions pending during cancellation, and a gzip input that contains no importable Chrome slices. Truncated Perfetto queries identify partial coverage without presenting their bounded result as an exact count of missing events.

## Stage evidence

- [A0 baseline and compatibility](A0.md) and [A1 independent package smoke](A1.md)
- [A2 evidence and storage](A2.md), [A3 Chrome and Perfetto](A3.md) and [A4 deterministic rules](A4.md)
- [A5 replay, verification and candidate packaging](A5.md), [A6 optional integrations](A6.md) and [A7 benchmark pilots](A7.md)

## Acceptance matrix

| Gate | Result | Evidence |
| --- | --- | --- |
| Q01 schema, unit, golden and reproducibility | Passed | 19/19 tests on Node 24.23.0 in Windows and in a clean Linux container. The offline research pilot used both rule variants on five immutable inputs, with 50 measured attempts, and audited their hashes and references. |
| Q02 clean package and no-SDK capture | Passed on Windows x64 and Linux x64 | The clean Windows consumer exercised the npm shim and 3 catalog record/diagnose runs. A separate clean Linux consumer used the installed bin, sandboxed Chromium, Perfetto and an ordinary catalog with no SDK files. |
| Q03 controlled cases | Passed within declared browser coverage | The packed test and real browser probes covered C01–C12. C04 and the C06 positive and batched negative controls used independent browser probes. |
| Q04 resolvable evidence and bounded claims | Passed | The consumer dereferenced each exposed finding reference. The offline audit checked missing-clock and candidate cases, and found zero unsupported verified claims. |
| Q05 replay and verification | Passed | C12 used 5 attempts per variant, one scenario hash and the same functional checks. The median of `network.duration.max` fell from 371.991 ms to 45.179 ms, a decrease of 87.85% against a 30% criterion fixed before measurement. Verdict `pass`. Unit cases exercise environment and functional mismatches. |
| Q06 light calls and job acceptance | Passed on Windows reference | Nearest-rank `debug_status` p95 of 0.697 ms idle and 0.319 ms during capture, 30 calls in each set. Job acceptance p95 was 2.967 ms, across 66 calls. |
| Q07 bounded output and query cursors | Passed on tested fixtures | The largest counted MCP result was 11,252 bytes with a 32 KiB default budget. The consumer and unit checks validate cursor scope, ordering and query limits. |
| Q08 cancellation, timeout, locks and cleanup | Passed on tested scenarios | After cancel and timeout the next capture succeeded. The Windows process scan found zero matching owned Chrome/DevTools processes after close. The store tests cover writer ownership and interruption recovery. |
| Q09 default summaries and sanitized export | Passed on six controlled canaries | The consumer found zero matches for the synthetic input, cookie, query, authorization, body and instruction canaries in its default outputs and sanitized export. Private raw-artifact limits are listed below. |
| Q10 real trace import and latency | Passed | The Chrome 158 catalog probe imported with Perfetto 59.1. Complete adapter wall time for five imports of the same small trace was 75.37 ms median, with a 71.82–79.78 ms range. The scale study separately measured up to one million synthetic trace events. |

## Controlled cases

The packed consumer covers ordinary catalog use, slow network, renderer work, handler processing, runtime exception, HTTP error, cancellation/timeout, independent overlapping work, missing Perfetto and a controlled intervention. The detached Chrome/Perfetto probe supplies independently timed queued input and the forced-layout positive and negative controls. The latter uses explicit LoAF attribution with extended capture.

| Case | Expected observation | Evidence |
| --- | --- | --- |
| C01 | Normal search; no injected slow request | local run output |
| C02 | Measured delay on the slow request | local run output |
| C03 | Long renderer main-thread task | local run output |
| C04 | Measured input delay and overlapping task candidate | Real Chrome probe local run output and the repeat runs in A3 |
| C05 | Processing-dominant Event Timing entry | local run output, including the handler-phase grouping regression |
| C06 | Forced layout with explicit evidence, plus batched negative control | Both outcomes passed on three attempts each. Initial captures in local run output and `session-LHGikm/`, repeats in local run output. |
| C07 and C08 | Uncaught runtime exception and actual HTTP error, with separate evidence | local run output |
| C09 | Cancelled and timed-out work yields terminal states, releases owned resources on close and permits the next run | local run output and local run output |
| C10 | Independent network and main-thread observations retain separate findings | local run output |
| C11 | Source unavailable and report partial when Perfetto is missing | local run output |
| C12 | Controlled reduction in network latency, 5 measurements per variant | Comparison and verification in local run output |

## Platforms and integrations

| Environment | Scope exercised |
| --- | --- |
| Windows x64 | Node 24.23.0, Chrome 158.0.8127.107, Chrome DevTools MCP 1.14.0, Perfetto 59.1, clean npm + live capture and verification. The reviewer also verified the pinned binary bootstrap and offline reuse with a fresh store. |
| Linux x64 | Node 24.23.0 and Perfetto 59.1 in a Playwright v1.64.1 Ubuntu container with the upstream Chromium sandbox profile and an unprivileged user. The exact candidate above ran with external networking disabled after installation. A clean `npm ci`, build and 19/19 tests passed separately from source. See local run output, local run output and local run output. |
| macOS arm64 | Pinned official Perfetto binary metadata exists. A clean install, browser capture and analysis were not run on macOS. |

Experimental WebMCP was exercised through public MCP calls with its explicit Chrome feature configuration. The regular catalog also passed with WebMCP disabled. Local source mapping resolved a real uncaught exception through `debug_query` and `debug_inspect`. MCPFS commit `48b359f59fb58b7d679594d42dadaa205fd2e62c` mounted the Linux server, read a saved report and used polling to retrieve a new read-only diagnosis without altering the store. Live browser-only checks also passed on terrain application and the independent Vue 3.5.24 stand. [Optional integrations and measurements](A6.md)

## Open limits

- The pinned DevTools MCP trace can include screenshots and other sensitive application details. The local raw artifact policy and the sanitized default export were exercised separately. The backend buffers raw capture, so the compressed trace byte cap is enforced at export.
- Basic layout events, long renderer tasks and interaction phases are measured in their supported scope. CPU attribution is limited to samples with an established renderer thread and interval. Worker and GPU profiling coverage remains incomplete. Top-level target checks and Chrome download controls operate within the owned browser. Application subresources retain Chrome network behavior.
- Strict TypeScript compilation covers the CLI and typed gateway/job modules. Browser, artifact and analysis modules include JavaScript validated at runtime using versioned schemas and tests.
- The release checks used headless browsers. The hosted Linux CI and macOS matrix, the full live model benchmark, paired capture overhead and native peak memory, and matched live terrain application WebMCP runs remain unmeasured. [Research evidence](A7.md)
