# AD-16 controlled memory diagnostics

Use the local fixture only and a visible pin for Chrome. The runner opens one owned headless browser/session per case sequentially. Freeze the fixture and runtime source hashes before starting the controlled cohort. The initial contract smoke is a separate subset and must stay outside the formal case count. No external traffic or app SDK is required. Memory work is invasive and remains separate from performance acceptance, browser responsiveness, CPU profiling, and GPU measurement passes.

The three snapshots follow prepared S0, eight typed load repetitions and S1, then a typed functional cleanup with no page reload and S2. Both `Opened` and `Closed` are semantic fixture signals backed by the local independent oracle. Use explicit collection before each snapshot in the controlled configuration, in addition to Chrome snapshot behavior. Keep the same target, isolate, document and heap enable namespace for each S0/S1/S2. Record artifact sizes, hashes, row limits and independent outcomes. All safe detail queries are scoped to one artifact. Retaining paths and dominator chains are a bounded inspected subset.

| Case | Expected independent evidence and corresponding claim |
| --- | --- |
| C13 listener | Eight listener payloads persist after visible teardown, an immediate retaining edge resolves, and the fixture reports eight active listeners. The cleanup variant removes listeners and leaves zero target payloads. |
| C14 detached DOM | Eight removed sections are retained in a fixture collection, and a sampled native button is detached. In the cleanup variant the detached collection and visible mount are empty. |
| C15 closure | Eight hidden closures and their payloads remain on the positive path. Clearing the closure collection frees the relevant payload class after cleanup. |
| C16 / C18 churn | Transient snapshots retain at most the baseline reusable sentinel. Two separate allocation-sampling passes run 36 steps each for churn and reuse, require matching functional checksum and at least 25 churn samples, and expect the churn's sampled bytes to exceed reuse by fivefold. A sampled value is not a census or proof of GC causality. |
| C17 bounded cache | Run eight load/teardown cycles before S1, confirming a two-key cache that plateaus during repeated cleanup. The same two entries remaining at S2 describe intended bounded retention. |
| C21 Wasm scope | An independently measured `WebAssembly.Memory` grows from one page to nine. The JS heap tool explicitly leaves Wasm accounting unavailable. |
| C26 local matrix fixture | The fixed two-key matrix cache must agree with a newly constructed result using the fixture's parity checks, and retain two entries with repeated teardown. Exact map application terrain and GPU behavior are outside this fixture. |

The synthetic listener payload contains one controlled canary, confirmed present in the private S2 heap. Every public reply seen by the runner is checked for its absence. Public class and callsite names are opaque references or exact-match markers against user-provided selectors. The fixture uses no real secrets. Offline comparison is repeated with a fresh read-only server and no connected browser. The report retains all cases, any unsuccessful query and explicit unsupported scopes.

```bash
npm ci
npm test
node research/AD-16/run.mjs /path/to/owned/chrome artifacts/AD-16 --smoke
node research/AD-16/run.mjs /path/to/owned/chrome artifacts/AD-16
node research/AD-16/verify-offline.mjs artifacts/AD-16/run-ID/result.json artifacts/AD-16/run-ID/store artifacts/AD-16/reanalysis.json
```

Retain result JSON as a safe report artifact. Heap snapshots, raw sampling profiles and browser stores remain local. The formal benchmark documents one cohort on one browser and OS. Native memory, GC pauses and resource attribution require separate supported measurements. A partial control outcome keeps G06 open in that scope.
