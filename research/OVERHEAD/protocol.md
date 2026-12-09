# OVERHEAD · AD-30 / AD-09

## Local lightweight reproduction

Use the approved Field Supply catalog and B0 WebGL fixtures through the existing [R7 runner](../R7/run.mjs). Run from the exact integration revision under test. R7 times source-level capture against an already-connected same-page reference with the same independent workload probe. Its result does not include service persistence, import or query costs. Keep this estimand separate from all end-to-end comparisons.

Before either series, record the source commit, clean tree, lockfile, fixture/probe/scenario and generated dataset hashes, browser binary hash/version and mode, DevTools/Perfetto versions if relevant, CPU, OS, GPU renderer/driver, viewport/DPR, cache/reset policy, available power/thermal readings and background activity. Preserve explicit unavailable fields. Match all settings within each pair. The R7 fixture protocol defines the viewports, readiness/finish checks and throughput denominators. The WebGL metric measures rAF scheduling intervals per second.

Reserve the physical machine, including CPU and GPU, for the entire campaign and record lease owner, host and start/end UTC in the private campaign log. An owned browser, application lock or confirmation from the runner cannot establish host exclusivity. Suspend parallel builds, tests, indexing, benchmarks and local inference. Log activity and contention against each arm/block in UTC. If the lease or attribution is uncertain, retain affected attempts with contamination status and keep the clean gate open. Finish the build and smoke checks before the timed series.

With a provisioned, approved Chrome binary and private output root:

```sh
npm run build --workspace @yakkuza13/agentic-debugger
node research/R7/run.mjs "$APPROVED_CHROME" "$PRIVATE_OUTPUT_ROOT" --smoke
node research/R7/run.mjs "$APPROVED_CHROME" "$PRIVATE_OUTPUT_ROOT" --pilot
node research/R7/run.mjs "$APPROVED_CHROME" "$PRIVATE_OUTPUT_ROOT"
node research/OVERHEAD/replay-r7.mjs
```

The last command independently replays the **archived** pilot, formal and overlap sensitivity from raw timestamps and functional flags. Pass the new pilot and formal result paths to the same command to audit their arithmetic. The replay does not verify lease logs. Keep the newly produced R7 results and their SHA-256 separately. Preserve the runner's pilot and formal snapshots, including failed setup, warmup and arm records. Do not retry an individual pair within a cohort. If the pilot requires changes, version the protocol and preserve the original pilot.

R7 uses a shared reference warmup per workload and shuffled balanced AB/BA blocks with seed `0x1aba2031` for the ten-pair formal cohort. Require the exact workload checks, at least 100 positive adjacent rAF intervals, a positive throughput denominator and completed trace-free baseline capture. Per eligible pair compute treated/reference − 1 for p95 and 1 − treated/reference for throughput. Apply the fixed ≤5% absolute median p95 shift and ≤5% median throughput drop only with ten valid clean pairs and successful functional checks. Preserve full-cohort estimates and label any predeclared contamination sensitivity separately. With fewer than ten valid clean pairs the gate stays open.

## Remaining comparisons

Use the same matching and eligibility rules for each relevant comparison, with a preflight per workload. Freeze a separate seed, warmup/reset, balanced order, capability fingerprints, independent oracle and exact comparison plan before formal execution. For five pairs, assign three blocks one order and two the reverse, seed the majority assignment and shuffle the block order. Preserve all arms, including unavailable arms with a reason, failed attempts with stage and contaminated attempts with the activity record. Run each real map application route separately at its exact revision and scenario. For floor-plan application prioritize completed phase/cycle throughput and preregister the equivalent to frame p95 if frame timing is irrelevant.

| Reference → treated | Quantity isolated or limit | Current disposition |
| --- | --- | --- |
| Plain app with same probe → connected idle | Standing Chrome/CDP/DevTools connection cost. Time cold startup separately from timed operations. | Not run. Needs matched plain-arm driver and exclusive Chrome. |
| Connected idle → `baseline` | Incremental lightweight browser capture. | Historical replay and local runner available. New exclusive pairs blocked. |
| `baseline` → `baseline` plus native frame observer | Incremental frame collection with the independent oracle shared. | Not run. Needs an explicit matched frame measurement configuration. |
| Probe-free → probe-on, each at identical collector settings | App-probe cost only where an independent external oracle works in both arms. | Unavailable in R7. Its timestamp/throughput oracle requires the probe. |
| Connected idle → network, LoAF, Event Timing or runtime alone | One collector per arm. Match preconditions and separately report the Long Tasks contribution where isolated. | Unavailable as isolated R7 capture modes. Requires scoped toggles and a common oracle. |
| Connected idle → `trace-interaction-v1`, `trace-layout-v1`, `trace-gc-v1`, `cdp-full` | Minimum-category and broader renderer costs. Trace artifacts and import are separately attributed. | Not run. Needs approved Chrome/Perfetto and capability checks. |
| Connected idle → `standard` or `extended` | DevTools modes individually. Native-only vs adapter attribution requires an identical native trace policy and output. | Not run. Needs approved Chrome/Perfetto. Unmatched native-only comparison is unidentifiable. |
| Connected idle → `cpu`, allocation live-only or allocation minor-and-major | Sampling costs at declared interval, scope and GC inclusion. Compare the allocation modes separately only at matching settings. | Not run. Needs Chrome and resettable scenarios. |
| Matched readiness/load/cleanup without snapshots → heap S0/S1/S2 | Measure semantic operation latency separately from each capture pause, duration, bytes and sampled memory peak. | Not run. Needs Chrome and lifecycle fixtures. |
| Probe disabled → supported GPU timer, lifecycle probe or supported combination | Incremental probe/bundle effects with identical backend, scene and external oracle. | Not run. No verified GPU backend, driver or matched driver fixture. |

For heavy/ablation studies require at least five valid pairs per relevant arm, and ten before asserting a specific overhead gate. Report per-run p50/p95/p99/max and N for frame intervals, completed operations and wall time, Long Tasks, CPU sampling scope, raw and persisted bytes, stage latency for capture/serialize/import/query, and sampled peak RSS separately for server, native child and browser process tree where available. Record sampling interval and OS semantics. Sampled peaks do not bound Chrome buffers or native allocations. Report individual paired effects, median, quartiles and range. Retain null measurements and reasons for absent counters. Compare imported versus capture-only from equivalent capture settings and log post-capture analysis separately. Use intrusive arms for diagnosis and keep registered verification pinned to its own profile and methodology.
