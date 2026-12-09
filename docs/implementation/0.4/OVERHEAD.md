# OVERHEAD · AD-30 / AD-09

**Partial. D-G07 remains open.** Evaluated integrated revision (archived privately), which includes supplied base (archived privately). Scope is §OVERHEAD, OH-01–05, of spec SHA-256 `8f5598f1bd878cd837cf480f16239740cf5a2fc9580046c6c9472783acba31f1`. No new timed measurements. Offline doctor found Chrome and Perfetto 59.1 missing, and DevTools MCP 1.14.0 available. A physical-host measurement lease was unavailable. The exact two map application routes, floor-plan application and their research inputs were absent from the approved inputs.

Reused the AD-09 runner from (archived privately) and added an [exclusive-run protocol](../../../research/OVERHEAD/protocol.md) and [offline replay](../../../research/OVERHEAD/replay-r7.mjs). The replay reads raw timestamps, recalculates eligibility and matched deltas, and checks the archived statistics and WebGL sensitivity digest. Functional status comes from the archived arm flags. The historical estimand is incremental `browser-observers-v1` capture against a connected idle reference, with the same fixture probe in both arms. Formal source (archived privately) ran on Windows x64, headless Chrome 158.0.8127.108, with Radeon 610M through ANGLE D3D11 for WebGL. It provides no live evidence for the current source, host or real applications. [AD-09 record](../0.3/AD-09.md) · Raw formal archive

| Archived cohort | Eligible pairs | Median p95 shift | Median throughput drop | Throughput drop range |
| --- | ---: | ---: | ---: | ---: |
| Catalog pilot | 5/5 | 0% | +0.03645% | −0.36581% to +0.30387% |
| WebGL pilot | 5/5 | 0% | +0.00164% | −0.84258% to +1.44859% |
| Catalog formal | 10/10 | 0% | +0.00682% | −2.43226% to +0.37662% |
| WebGL formal, includes overlap | 10/10 | 0% | approximately 0% | −15.56521% to +0.97237% |
| WebGL formal sensitivity, blocks 1–6 | 6/10 | 0% | +0.00055% | See replay output |

Positive throughput drop means the capture arm was slower. Catalog throughput counts completed searches. WebGL throughput counts rAF intervals per second. Zero median p95 shifts are at archived probe precision. CPU work overlapped late WebGL. The six-pair exploratory sensitivity excludes blocks 7–10, preserves the ten-pair denominator and cannot establish host exclusivity. Raw pilot archive · Overlap record

| Criterion | Disposition |
| --- | --- |
| OH-01 | **Open.** Archived cohorts meet the historical descriptive local thresholds. Current exclusive catalog/WebGL pairs and all exact real-workload pairs were unavailable. |
| OH-02 | **Open.** The protocol lists the heavy and ablation comparisons, with explicit unavailable or unrun arms. No paired heavy effects, stage measurements, bytes or process peaks were obtained. |
| OH-03 | **Partial.** Matched historical arms estimate incremental capture only. Startup, idle connection, native/backend versus adapter costs, and app-probe effect have no independent measured contrasts here. |
| OH-04 | **Partial.** Retained raw samples, seeds, eligibility, order, original counts and overlap sensitivity. Offline recomputation passed. A current campaign with an exclusive lease, per-arm activity records and independent reviewer signoff remains open. |
| OH-05 | **Partial.** Existing planner metadata distinguishes baseline and intrusive profiles, and regression tests cover trace profile/policy mismatches. No new measured overhead classification was justified. |

`npm test` exited 0 on Linux x64 and Node 24.23.0 with 167 passed, 2 skipped and 0 failed. `node packages/server/dist/cli.mjs doctor --offline`, the replay syntax check and both replay invocation forms exited 0. A duplicate timestamp introduced into an in-memory copy of a pilot arm caused the replay to exit 1 despite the stored eligible flag. Final diff review and whitespace checks passed.
