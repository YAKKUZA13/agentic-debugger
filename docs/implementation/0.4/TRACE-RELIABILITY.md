# TRACE-RELIABILITY · AD-41/08

Implemented against (archived privately) with §3 TRACE-RELIABILITY, T-BUDGET, and D-G04 from the selected 0.4 specification (SHA-256 `8f5598f1bd878cd837cf480f16239740cf5a2fc9580046c6c9472783acba31f1`). The branch includes (archived privately) (AD-36–38). The implementation extends the existing AD-08 CDP coordinator from (archived privately), the lightweight baseline, and the current planner and evidence contracts.

## Capture policy

`debug_capabilities` lists the versioned direct-CDP policies. `debug_plan` retains baseline for ordinary interaction timing, recommends the scoped layout profile when saved evidence is insufficient, and accepts explicit `interaction-trace` and `gc-investigation` hypotheses. Record and replay accept the fixed profile IDs. Categories and hard policy ceilings come from server code.

| Profile | Purpose | Duration ceiling | Chrome buffer | Stream / compressed spool ceiling |
| --- | --- | ---: | ---: | ---: |
| `trace-interaction-v1` | User Timing and renderer tasks | 5 s | 8 MiB | 16 / 8 MiB |
| `trace-layout-v1` | User Timing and layout | 5 s | 16 MiB | 32 / 16 MiB |
| `trace-gc-v1` | User Timing and raw V8 GC diagnostics | 5 s | 8 MiB | 16 / 8 MiB |
| `cdp-full` | Existing broad renderer categories with V8 CPU sampling | Existing scenario window | 32 MiB | 96 / 64 MiB |

The scoped profiles omit CPU stack and GPU sampling. Chrome category discovery gates dispatch, and scoped Perfetto evidence requires a matching document marker pair and observed events. GC currently yields a private diagnostic artifact and no verified scoped GC metric. GPU and compositor coverage remain unavailable. Existing `standard` and `extended` still use DevTools. If a legacy pass loses Chrome or exceeds its export budget, use baseline for the verification workload and plan a separate scoped diagnostic pass.

The trace lease, buffer reporting, deadlines, disk headroom, gzip bounds, and hash checks operate independently of workload collection. Buffer pressure requests an early end and a partial result. The duration ceiling can produce a valid short artifact while the workload finishes and independent telemetry drains. That artifact cannot supply a full-workload trace mapping. Failed streams carry stage and reason metadata and may have a private quarantine digest. Uncertain CDP cleanup invalidates the owned session. A later pass requires a separate request. Registered criteria pin the trace policy fingerprint, which also enters the comparison environment. Existing registrations and historical artifacts remain readable.

The active duration is sampled from CDP start acknowledgement to the stop request. Chrome and the CDP client can buffer or materialize data before the server observes it. The diagnostic server and Linux Perfetto child RSS measurements are samples. They do not measure browser or process-tree peaks or enforce an RSS ceiling.

## Acceptance and verification

| Criterion | Result |
| --- | --- |
| TRACE-01 | **Blocked.** The frozen AD-08 fixture and runner are tracked, but offline doctor reported Chrome and Perfetto 59.1 missing. No new 10-attempt series, scoped import, phase comparison, or browser RSS measurement was possible. Historical results retain their original scope. |
| TRACE-02 | **Partial, fixture verified.** A synthetic CDP stream crossed the 96 MiB cutoff by one 256 KiB chunk. The service recorded `stream-limit`, retained bounded private quarantine and independent runtime evidence, and issued one trace start. A separately requested interaction profile produced a hash-matched complete artifact. Its run stayed partial because real Perfetto was unavailable. No native oversize workload or process-tree peak was measured. |
| TRACE-03 | **Partial, fault fixtures verified.** Tests cover finalize and close stalls, disconnect, buffer pressure, invalid stream/JSON/gzip, IO interruption and simulated capacity failure, disk headroom and store quota, cancellation, concurrent leases, stale completion, cleanup, and a later capture. An owned local import fixture was killed on timeout, checked for exit, and followed by a separate successful fixture import. Native Chrome process cleanup and real storage exhaustion remain unmeasured. |
| TRACE-04 | **Partial.** The unsupported-category fixture dispatches no trace. Mock Perfetto output verifies excluded sources, missing target evidence, and a 401-row layout sentinel yielding 400 reported rows with an unknown dropped count. Real renderer, GPU, and compositor category coverage and native SQL execution are open. |
| TRACE-05 | **Blocked.** The original 302-marker map application project and the separate two-marker project were absent from the approved inputs. Neither target-specific 10-attempt series ran. G02 remains open. |
| TRACE-06 | **Verified locally.** The service fixture completed baseline with Perfetto missing. Tests cover profile and policy mismatch, registered fingerprint enforcement, and planner separation of diagnostics from verification. Native equivalence and overhead measurements remain open. |

AD-26 lifecycle regression is **partial**. Document-event tests exercised same-document identity, old-document drain attribution, reused contexts, iframe exclusion, and an explicit BFCache coverage gap. Native replaceState, pushState, hash navigation, Back/Forward, reload, iframe and BFCache restoration, C31, and terrain application remain blocked on approved browser inputs and the external terrain application workload. OOPIF remains outside the top-level target policy.

`npm test` exited 0 on Linux x64 and Node 24.23.0 with 116 passed, 1 skipped, and 0 failed. The skip was the existing opt-in live Chrome static-correlation test. Final diff review and `git diff --check` passed. Offline `doctor` reported DevTools MCP 1.14.0 available and Chrome and Perfetto 59.1 missing. No dependencies or workload inputs were fetched.
