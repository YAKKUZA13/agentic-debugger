# FRAME-METRICS · Agentic Debugger 0.4

AD-39, FRAME-01–05. The checkout started at (archived privately) (NET-COVERAGE), above BUILD-IDENTITY and CONTRACTS. The (archived privately) AD-36 backend research and AD-37/38 TypeScript and CPU correlation already existed. This package uses the existing document tracker, immutable Evidence v1 and registered v2 comparison paths.

## Capture and metric decisions

- Set `scenario.measurement.frames: {}` in `debug_record`. Replay uses the saved scenario. The private top-level observer starts after reset, warmups and capture setup, before the first workload action. It stops after the steps, assertions and settle period. Memory capture requires a separate recording. Use `capture: "baseline"` for a frame recording without a trace.
- `maxIntervals` defaults to 1,500 per document and `maxDurationMs` to 60,000, subject to the enclosing capture deadline. `sampleEvery` defaults to 1 and retains every Nth adjacent pair when set higher. Subsampled, interrupted and capped evidence remains inspectable and is excluded from verification. Known discarded counts are distinct from unknown total loss.
- `precisionDigits` defaults to `"native"` and accepts 0–3 to round interval durations in milliseconds. Evidence retains the original timestamps. The browser's native timestamp resolution is unknown. `thresholdMs` is optional and the threshold count uses strict greater-than on the reported interval duration. Set 16.67 explicitly if that is the registered workload threshold.
- Each document has a separate native clock. The probe drops cropped boundary portions and breaks adjacency on invalid timestamps. Hidden state stops the probe and cross-document or BFCache gaps make whole-window metrics ineligible. Headless configuration is part of the comparison stratum. Browser-internal throttling while visible is unverified.
- Registry definitions cover per-run nearest-rank p50/p95/p99 (minimum 2/20/100 intervals), max, count, optional threshold count, and scheduling rate in Hz over the span of complete intervals. The server compares medians of eligible per-run values. The scheduling rate describes rAF callbacks. Read scoped rows, clock, window, counts and limits through the paged `timeline.window` query using the frame coverage clock ID.
- The API change adds optional scenario settings, registry entries and the Hz criterion unit. It reuses existing Evidence v1 kinds and units for interval rows. Historical scenarios with absent settings still parse without a probe. Legacy evidence and registered-criteria golden tests pass.

## Acceptance

| Gate | Actual result |
| --- | --- |
| FRAME-01 | Verified with deterministic timestamps. Controls cover tied durations and timestamps, zero before the window, negative and NaN timestamps, a backward timestamp, boundary censoring, gaps, empty coverage, threshold equality, subsampling and saturation. A 100-interval golden yields p50 10 ms, p95 10 ms, p99 30 ms, max 40 ms, count 100 and rate 100,000 / 1,050 Hz. Missing and truncated coverage yield no measured count. |
| FRAME-02 | Open. Chrome was unavailable through the repository's offline prerequisite check. The independent real-browser probe, delayed and negative-control cases, clock agreement and a separate probe-on/probe-off observer-effect measurement remain unmeasured. |
| FRAME-03 | Local fixture verified, formal browser runs open. Five deterministic attempts per arm through the registry and registered decision logic yield a baseline median max of 52 ms, PASS at 32 ms, FAIL at 49 ms, and INCONCLUSIVE when one current run lacks evidence. Functional checks pass. These are fixture values. |
| FRAME-04 | Partial. Local tracker and probe controls exercise same-document identity, reload segmentation, BFCache gaps, visibility and cancellation. The memory entry point rejects frame-enabled scenarios. Real Chrome navigation, BFCache and capture isolation remain open. |
| FRAME-05 | Open. The exact approved map application B4 application and workload were unavailable. The historical 20% map application gate was not rerun. |

An independently approved app-render timestamp source was unavailable. MapLibre and Three.js render metrics remain open as separate application-reported evidence.

An initial test run exposed two capability-output failures. Moving probe discovery into the existing typed backend map fixed both. The final `npm test` built both packages with 105 passing tests and one skipped existing live Chrome test. `git diff --check` passed. Changes are unstaged.
