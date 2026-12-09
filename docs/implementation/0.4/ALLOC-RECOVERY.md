# ALLOC-RECOVERY · AD-45

**Status: implemented with live acceptance open.** The selected v0.4 specification defines ALLOC-01–06 in its AD-45 section. Work started at (archived privately) (HEAP-SCALE), a descendant of (archived privately) (AD-36–38). AD-16 ((archived privately)) supplied the main-renderer CDP sampler and private memory artifacts. This change uses those paths, the existing capture planner and the existing job lease.

Sampling reports preflight, start, workload, stop, validation, serialization/storage, checkpoint, normalization and cleanup failures in `debug_status.result.allocationFailure`. The envelope carries a reason, scope, inclusion, interval, fingerprint, retry policy and committed stage references where available. Raw profile fields stay in the private store. An uncertain native stop closes the owned session before the job releases its lease. The caller can connect again and submit an explicit capture.

`debug_memory` sampling accepts an optional `budget` with `maxProfileBytes` and `estimatedAllocationBytesPerSecond`. The planner accepts the same budget under `allocation` and uses its declared `budget.captureMs` as the proposed workload window. The estimate uses the supplied rate, window and interval with a fixed heuristic for profile overhead. With no supplied rate, the estimate is unknown. The native CDP response arrives whole, so the 8 MiB downstream limit and estimate cannot bound native or transport peak memory. The planner keeps timing and allocation captures in separate passes. Inclusion stays explicit and participates in the method fingerprint.

`debug_memory` with `mode: "allocation-replay"` accepts the parent capture ID in `profile.artifactId` and uses the committed S0 profile. It verifies the source digest and produces bounded pages of hashed callsite groups and CDP-reported sample weights. Replay also reads legacy sampling checkpoints. Symbolization is reported as unmapped. Sample weight and count describe the returned profile, with GC attribution unavailable.

| Criterion | Verification and remaining gap |
| --- | --- |
| ALLOC-01 | Partial. A local CDP fixture verified early refusal and successful collected-mode capture and storage under a declared window and byte cap. Target-relevant Chrome sampling and a separately registered usable alternative remain open. |
| ALLOC-02 | Open. The C16/C18 workload and historical AD-16 results are available under `research/AD-16`. Chrome was absent from the supported system paths and the provisioned Playwright executable path was missing. No new three-per-arm live captures, checksum or churn effect were measured. |
| ALLOC-03 | Verified on local transport/store fixtures. Malformed profile, missing samples, unknown sample node, isolate mismatch, node/sample/byte caps, file failure, injected ENOSPC, stop cancellation and the configured 7.5-second stop deadline have typed outcomes. The session slot clears and a subsequent fixture session completes. Real browser teardown remains unverified. |
| ALLOC-04 | Verified planner estimate refusal, mode-specific fingerprints, exclusive pass separation and public capability output. A collected-mode capture checks the owned loopback Chrome protocol for both inclusion flags before starting. That native check remains unverified on this host. Existing criteria are untouched. |
| ALLOC-05 | Verified canonical repeated replay, bounded paging, digest rejection, a committed profile after cleanup failure, and legacy replay through read-only stdio. Extra source-map fields cannot produce an attribution. Mapped source resolution belongs to SYMBOLS. |
| ALLOC-06 | Open. The authorized inputs did not include floor-plan application worktrees or capture data. No paired live allocation or separate retention result was measured. |

Final verification on Node 24.23.0: `npm test` passed (133 passed, 1 live-Chrome test skipped, 0 failed). The final diff was reviewed and `git diff --check` passed. Changes are unstaged.
