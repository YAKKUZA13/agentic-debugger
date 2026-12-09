# R7 paired observer-effect measurement

This protocol measures one relevant local comparison on two workloads. The baseline arm runs the versioned browser-only `baseline` collector. The reference arm uses the same owned headless Chrome application and typed scenario reset/readiness/actions with no scoped observer capture. The standing isolated DevTools and CDP connections, runtime error listener, probe and page handling are shared so the estimand is the incremental cost of starting and stopping the lightweight profile. Launch and idle connection cost remain separate unmeasured arms.

The ordinary frontend is the existing Field Supply catalog served locally with its optional SDK off. Its application searches the same 120-part dataset through the same HTTP handler and renders each result set. A fixture-only probe captures rAF timestamps and 24 completed searches. Each API request has a 45 ms local delay and the probe schedules the next search after 35 ms. The graphics workload is the B0 local 1920×1080 at DPR 1 WebGL readback fixture with 302 markers and six seconds of motion. Its own timestamp and progress probe reports rAF and frames, without GPU presentation claims. Use one reference warmup per workload in the owned session, then a scenario reload in each measured arm, matching cache policy, viewport, fixture hashes and browser environment. Return checks require scenario success and the known operation count or 302 markers. No external app requests or SDK bundles are needed.

- Exploratory cohort has five AB/BA paired blocks on each workload with seed `0x7bc690ef`. Formal cohort has ten with seed `0x1aba2031`. Assign balanced AB/BA orders by seeded Fisher–Yates shuffle per workload. Keep cohorts separate. Freeze the exact runtime and fixture hashes for each cohort. All attempts and warmups remain in the output, including failed paired arms.
- One valid arm requires both functional assertions, all three scenario steps, an independent ready signal, at least 100 positive rAF intervals, a positive throughput denominator and the workload's required operation count or markers. The baseline arm additionally requires completed browser observation capture and no native trace. Match both valid arms or leave the pair ineligible. Require all ten pairs for each formal local workload gate.
- Compute nearest-rank per-run rAF p50/p95/p99 and actual event count. Report complete operation throughput from the ordinary app probe and rAF scheduling intervals per second from WebGL. Use each matched pair's `baseline/reference − 1` for p95 and `1 − baseline/reference` for throughput drop. Gate uses absolute median p95 perturbation ≤5% and median throughput drop ≤5%, with fixed functional assertions. Report individual paired deltas, medians, quartiles and ranges. An exploratory cohort is not a gate. Small cohorts do not establish population reliability or causal estimates for arbitrary workloads.
- Record active hardware renderer if the graphics API supplies it. Keep GPU access exclusive and avoid co-tenant browser experiments during paired measurement. Retain the versions, OS and source/fixture digests. Native backend RSS, probe-alone cost, thermal/power telemetry and non-Chrome platforms are outside this run. GPU timer/worker, heap, allocation, compositor/CPU trace, individual collector ablations, headful strata and exact map application require separate work. R7 and G04 remain open until the required map application measurements and remaining protocol arms are run.

The standalone stdio smoke records, diagnoses and replays `baseline` with an intentionally missing Perfetto executable. It checks the capability, completed manifest, no trace artifact and `not-applicable` trace coverage. It measures API behavior separately from the paired instrumented-source runs.

```bash
npm ci
npm test
node research/R7/run.mjs /path/to/owned/chrome artifacts/R7 --smoke
node research/R7/run.mjs /path/to/owned/chrome artifacts/R7 --pilot
node research/R7/run.mjs /path/to/owned/chrome artifacts/R7
```

`result.json` carries the probe samples, per-attempt provenance and paired results. Temporary browser profiles, managed stores and OS process data remain local.
