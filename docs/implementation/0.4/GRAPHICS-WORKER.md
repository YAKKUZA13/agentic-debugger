# GRAPHICS-WORKER · GRAPH-01–08

Partial implementation of W1–W3 (historical AD-31, AD-43, AD-50) on (archived privately), a descendant of the assigned (archived privately). AD-36 supplies static readback controls and AD-37/38 correlate TypeScript heuristics with CPU evidence. The existing CPU collector targets the main renderer. The integrated trace profiles have renderer-category scope. Those sources establish neither Worker samples nor GPU timing.

Use `debug_page` with an idle owned session and either `view: "workers"` or `view: "graphics"`.

- **Workers.** A filtered `Target.getTargets` snapshot admits same-origin HTTP(S) dedicated Workers with proven owned main-frame ancestry, including eligible nested Workers where Chrome reports that ancestry. It returns up to 32 document-scoped opaque IDs from a scan of up to 1,024 entries. Missing ancestry for a matching origin or exhausted limits yields partial coverage. Navigation invalidates an in-flight reply. URLs, titles, raw target IDs and payloads stay out of the result. Point-in-time inventory can miss Workers between reads.
- **Graphics.** Browser-target `SystemInfo.getInfo` returns up to eight device ID pairs, numeric driver versions and a recognized backend when reported. Known software renderer strings yield `software-reported`. All other acceleration remains `unverified`. This is browser-global configuration. It supplies no GPU timing, utilization or memory value.
- Both views expose their CDP source and scope, and use the existing page exclusion for recording and live memory capture. Their inventory request has a 2.5 s deadline after document resolution. Capabilities and the planner surface the diagnostic views and explain unavailable measurement sources. The metric registry exposes no new comparable metric from these point-in-time results.

| Criterion | Evidence and remaining gap |
| --- | --- |
| GRAPH-01 / C19 | Partial. Local CDP reply fixtures exercised multiple targets, deduplication, removal between snapshots, changed document identity, child-frame and unowned exclusions, missing ancestry and limits. Real stdio rejects unowned and read-only access. Live discovery and termination, attach/detach, cancel/reload, and separate named Worker CPU stacks remain open. |
| GRAPH-02 / C20 | Open. Message transport stages require approved endpoint IDs, clock alignment and transfer evidence. No message timing, copied/transferred comparison, DEM decode fixture or pixel parity was measured. |
| GRAPH-03 / C22–23 | Partial. Configuration fixtures covered software reporting, unverified acceleration, device limits and privacy filtering. Live browser configuration, scoped GPU activity, hardware confirmation, CPU/GPU-bound and readback controls, timer availability/disjoint/hidden controls and WebGPU timing remain open. |
| GRAPH-04 / C27 | Open. WebGL handle and context lifecycle remain explicitly unavailable. No disposal probe, retention result, context-loss run or three 10-cycle trials. |
| GRAPH-05 / C21 | Offline oracle executed on Node. Wasm grew from 65,536 bytes to 589,824 bytes over eight growth calls. The product reports Wasm linear memory, Worker heap, native RSS and VRAM unavailable. Browser counter acceptance remains open. |
| GRAPH-06 | Partial. Capability reasons surfaced over stdio on Linux x86_64. C21 and the fixture subsets listed above ran. Live C19–C23/C27 replay and browser/OS/target support validation remain open. |
| GRAPH-07 | Partial. Typed source and scope metadata, ownership, read exclusion, filtering, limits and planner guidance are implemented. The views return transient results. Persisted evidence refs, per-phase metrics, symbolization for Worker stacks, live recovery and measurement overhead remain open. |
| GRAPH-08 | Blocked. The approved inputs lacked the exact map application and floor-plan application workloads and a provisioned Chrome executable. No hardware run or real application measurement was performed. |

## Verification

- Node 24.23.0 on Linux x86_64. The focused run `node --test packages/server/test/{graphics-worker,page-diagnostics,planner,documents,trace-capture,cpu-profile}.test.mjs` exited 0 with 47 passed and one Chrome-dependent skip. The skipped fixture exercises the two new views through stdio when an approved Chrome executable is configured.
- `npm test` exited 0 with 154 passed, two Chrome-dependent skips and zero failures. The focused run also checked the final page fixture edit. Reviewed the final tracked diff and the new files, and `git diff --check` passed. Changes are unstaged.
