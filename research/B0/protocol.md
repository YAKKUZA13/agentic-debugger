# Agentic Debugger 0.2 baseline reproduction

Use the public MCP stdio interface from a clean checkout of (archived privately). Run one owned Chrome process with a loopback-only self-contained app. `npm ci` and `npm test` build the runner dependencies and the server. Use the existing packed Windows consumer separately for the original gates. Pin the actual browser and expected Perfetto 59.1 binary and record their observed versions. Keep raw browser output in the ignored private artifact store.

```powershell
npm.cmd ci
npm.cmd test
node research/B0/run.mjs '<path-to-chrome>' '<path-to-perfetto-59.1>'
```

The probe rewrites its private `result.json` after each attempt with the job outcomes and source coverage, and reads only allowlisted provenance from its own fixture store. Use `-` for the Perfetto argument only to exercise unavailable behavior. `node` and the target server's npm dependencies must be available. The runner uses one Chrome at a time and launches no third-party page.

| Observation | Predeclared test |
| --- | --- |
| F01 | Record one six-second loopback WebGL workload in extended mode with 302 DOM markers, at 1920×1080 with a 15→45° angle. Track trace/Perfetto availability, artifact size and server job phase transition bounds. A complete local trace is a positive control. A partial local trace is independently reported. Neither resolves the map application reliability gate. |
| F02 | Compare a static URL and 100 native `history.replaceState` hash changes with the same application workload. Independently generate two known long tasks, one on the initial click and one after the animation. Validate no application errors and exact count of emitted hash updates. Compare top-level long-task/Event Timing coverage and observer-loss reason against the static-page control. This is a reduced C31 reproduction. |
| F03 | Retain application rAF scheduling intervals from one fixed-order untraced warmup and the subsequent traced WebGL pass, each from its own page document. Nearest-rank p95 is reported only per attempt with the full interval sample. No overhead or effect-size inference follows from this measurement, where the order is fixed, and separate R7 paired controls remain required. |
| F04 | Use a separate owned browser and an intentionally missing processor, record two completed application runs producing a known delayed HTTP request, then compare `network.duration.max`. Look for complete scoped network observations and available metric data in the reports, original run-level partial status, and 0.2 exclusion in the comparison. |
| F05 | Independently submit two bounded warmup attempts of the same missing `visible` selector with 650 ms deadline, then one known-ready recovery control. Retain all terminal states. This reproduces the failure class without replaying the unavailable B2 harness or its original 60/90-second budget. |

Do not treat rAF intervals as actual display presentation, a synthetic WebGL result as map application, or upstream status polling observations as exact internal phase timestamps. A negative-control failure is an observed outcome. Status from this probe cannot confer acceptance on the 0.3 candidate.
