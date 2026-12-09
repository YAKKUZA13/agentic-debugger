# Agentic Debugger 0.4 live acceptance

**Release on hold.** The checkout remains at package version `0.3.0-dev.0`. This report contains aggregate findings. Application inputs, captures, host sessions and per-run evidence stay private. The original Linux-only run is summarized in [FINAL-RELEASE](FINAL-RELEASE.md).

## Remaining release work

| Package | Priority | Exit evidence |
| --- | --- | --- |
| Map application trace capture and category discovery | P0 | A bounded renderer trace and Perfetto import with native navigation. The historical two-marker benchmark stays outside the release claim while its inputs are unavailable. |
| Floor-plan application native verification | P0 | A sealed native verdict over attested baseline and intervention builds, with an independent, scoped parity result. |
| CodeQL security controls | P0 | Checked MCP handler data-flow controls, both pinned suite runs against the candidate, and disposition of findings. |
| Capture profile overhead | P0 | Paired measurements for the main capture profiles with workload, environment, uncertainty and unavailable comparisons recorded. |
| Hosted MCP benchmark | R&D | A completed, matched hosted comparison with recorded model and host provenance, usage and graded outcomes. Negative and inconclusive results remain valid research outcomes. |

GPU, Worker profiling, Wasm accounting, subagent effectiveness and CodeQL's value as a diagnostic backend are outside the 0.4.0 release claims. The historical gate dispositions below retain their original scope.

### Closeout results

- **Map application.** Chrome returned an empty legacy category list. The Perfetto descriptor listed 294 categories, including both required by `trace-layout-v1`. Perfetto imported the scoped trace. The trace reached the five-second profile limit, so route coverage was partial. [CDP Tracing](https://chromedevtools.github.io/devtools-protocol/tot/Tracing/#method-getTrackEventDescriptor)
- **Floor-plan application.** Independent geometry and UI parity checks matched on both builds. Both cold sessions established the initial build ID and passed all functional steps and assertions. Both ended with `BUILD_IDENTITY_MISMATCH` when the PDF workflow created a dedicated worker. The parity result is scoped to the independent probe.
- **CodeQL.** Both pinned JavaScript/TypeScript 2.5.2 suite runs yielded the same previously triaged SDK randomness finding. The pinned custom query returned the two expected local flows from request arguments to schema validation and from the validation result to dispatch. It found no direct local raw-argument flow to dispatch. Independent review remains open.
- **Profile overhead.** Five valid pairs per profile on the Windows loopback workload against a connected idle browser. Median throughput dropped 9.2% with `standard` and 11.4% with `extended`. The median change for each of the other five profiles was within ±1.6%. These source-level figures cover browser capture and exclude Perfetto processing and store persistence. Physical-host exclusivity and real-application overhead remain open.
- **Hosted benchmark.** OpenCode 2.2.7 completed three paired synthetic C34 cases for each of DeepSeek Flash and Qwen4. On each model the workflow arm returned three correct, audit-checked answers, preserving one `fail` and two `inconclusive` native verdicts. The direct-tool arm returned zero fully correct answers on each model. It repeatedly inspected saved results. Two Qwen trials reached the 60-second timeout. DeepSeek direct trials reached 16 model steps. Excluding smoke runs, median recorded tokens were 3,302 for the workflow and 84,833 for direct calls on DeepSeek, and 4,192 and 151,124 on Qwen. Direct totals include recorded work before timeouts. Billing was unavailable. The workflow offers a JSON text representation through its research bridge, and the direct arm uses the MCP's native tool results. The task family, output representation and model step limits scope the findings to these host configurations.

  The 25.7× and 36.1× ratios divide the median recorded token counts for the two arms. They include unsuccessful direct-tool attempts. Under DeepSeek, removing cache reads changes the medians to 2,278 and 20,321 tokens (8.9×). OpenCode's per-message cost estimates have a 14.2× median ratio, with provider billing unavailable. The 57 DeepSeek assistant records from SQLite reproduce the CLI token totals exactly. Qwen's in-memory sessions left per-trial CLI totals.

  Codex CLI 0.176.0-alpha.10 completed the same three C34 cases on `gpt-6.2-sol` with low reasoning effort. Both arms passed all three cases and preserved the native verdicts. Median total tokens were 38,839 for the workflow and 57,799 for direct calls (1.49×). Excluding cache reads, the medians were 6,143 and 10,695 (1.74×). Native request records, cumulative rollout counts and CLI turn totals agree for every trial. The earlier Codex experiment failed to dispatch tools. A diagnostic replay identified the approval prompt, and the paired run explicitly approved only the synthetic stand's allowlisted MCP calls. · [Earlier experiment](../../../research/R11/model-report.md)

## Browser and memory

| Check | Measured result and scope |
| --- | --- |
| Frozen R6 | Three serial five-profile repetitions. MCP returned the single expected HTTP 202 in all 15 attempts, and neither the server nor MCP observed an HTTP 418. Each request had headers and no terminal event in its capture window. The network duration stayed partial. Structural event ordering and sample hashes are in the private run stores.  |
| Network lifecycle | The owned Chrome fixture and local HTTP oracle exercised completed 200/202/404/500 responses, a 302 redirect, a cancelled response, transport failure, cache reuse and an open SSE response. The browser reused the cached resource after one server request. MCP retained one pending leg and reported zero cap drops.  |
| AD-08 renderer trace | The first ten runs imported their traces but all ten runs were partial. Chrome stamped `loadingFinished` slightly earlier than `responseReceived` on ordinary requests, so the collector discarded valid terminal events. After the fix, ten of ten runs met the frozen WebGL fixture criteria, including complete capture and Perfetto import. This used Chrome 158.0.8127.107, Perfetto 59.1, and the local WebGL fixture.  |
| Registered frame and phase | Five measured browser attempts per arm and one warmup per arm used a controllable renderer stall, independent in-page rAF timestamps and two attested deployments. Both the oracle and MCP measured median maximum intervals of 150.0 and 8.4 ms. The initial verdict was INCONCLUSIVE because the phase clock recorded a fractional offset from zero. The fixed verifier read the original phase windows without rewriting them. The new sealed verdict passed, including the registered phase-duration and build checks. A separate live 5+5 control reversed the deployment conditions and returned the expected native FAIL on the frame criterion. |
| Large native heap | Three application snapshots initially exceeded the aggregate analyzer's per-string limit. With the bounded large-heap opt-in correction, each pair produced an identical result in three repeats. Every response was under 32 KiB. |
| Local AD-16 | Complete heap triples and independent listener, detached DOM, closure and cache controls, plus `minor-and-major` allocation controls. The independent Wasm oracle grew linear memory from one page to nine. MCP reported Wasm accounting unavailable.  |

The network regression covers both terminal timestamps and HTTP-status eligibility. The phase fix uses the first boundary reading as its origin and accepts consistent nonzero windows from earlier captures. The heap correction preserves the default string cap and bounds the larger per-string and cumulative budgets to the existing owner-enabled large-heap mode. File-symlink controls run wherever the OS allows creating file symlinks. Windows refused the two file symlinks in this run, and the Linux suite exercised both controls.

## Real applications

- **Floor-plan application timing.** Five measured attempts per arm followed separate warmups. Median scenario time fell 18.0% and median load-phase time fell 19.8%. All functional assertions passed. The sealed native verdict remains **INCONCLUSIVE** on build attestation.
- **Floor-plan application allocation and heap lifecycle.** All six allocation passes completed at 128 KiB intervals. Six independent heap triples reached verified readiness and post-cleanup. All 18 pair comparisons returned bounded results through public MCP. Different-project and undo-cap controls remain open.
- **Map application.** Two initial pilots passed the functional assertions. One stopped on trace buffer pressure and the other returned an empty category list. The corrected category discovery enabled the bounded import described above. Full route coverage and a fixed terrain input set remain open.

## Observer effect

The current-source R7 lightweight pilot produced five valid matched pairs each on the Field Supply catalog and local WebGL fixture. Median p95 rAF perturbation was 0% in each cohort. Median throughput drop was +0.118% on the catalog and −0.0016% on WebGL. This was the incremental baseline capture comparison against a connected idle browser. The agent ran no other browser measurements during the pilot. Physical-host exclusivity was unverified, and the formal ten-pair and heavy-profile studies remain open.

## Defensive audit and skills

- CodeQL 2.27.6 analyzed the public MCP repository plus the acceptance changes with the pinned JavaScript/TypeScript 2.5.2 default suite under default and `ai` threat models. Both returned one identical `js/insecure-randomness` finding at `src/core.ts:96`. Manual triage traced the fallback value to an in-process SDK recording ID and monotonic operation sequence. The finding is a false positive for a security-sensitive randomness requirement in this scope. The pack scan found no named JavaScript MCP SDK model.
- The offline R11 probe reproduced the expected **FAIL** on the C34 regression with both call routes. Each used seven underlying MCP calls. Response envelopes totaled 4,505 bytes for direct calls and 4,506 bytes for the skill path in this attempt.

## Development package

After the map application correction, the source suite passed on Windows with 173 passed and three platform skips, and on Linux with 176 passed. The first Windows attempt used temporary stores inside the synced checkout and failed one heap cancellation control. The isolated test and the full rerun using the native Windows temporary directory passed.

The previously tested archive `yakkuza13-agentic-debugger-0.3.0-dev.0.tgz` is 206,699 bytes with SHA-256 `2d94747255fb6ebd434d018ccfea2ae2af67b33690b0c1428e57476caf56954b`. It predates the map application category discovery correction. The consumer fixtures bind the baseline and intervention to independently declared, observed deployment IDs.

- Windows x64, Node 24.23.0. The suite passed 171 cases with three platform skips and zero failures. The full installed consumer verified the package shim, tools and resources, four skills, live catalog capture and comparison, raw export authorization, cleanup, and offline reuse. The catalog issued zero SDK requests.
- Linux x64, Node 24.23.0. A pinned Playwright container with networking disabled passed all 174 tests. It installed and exercised the exact same archive digest with the full consumer, zero SDK requests and zero owned child processes after close. The attested C12 catalog intervention passed on both hosts.

## Release status

| Gate | Decision and remaining scope |
| --- | --- |
| D-G01 | Partial. Live discovery and compatibility passed on both platforms. Tracker reconciliation and owner sign-off remain open. |
| D-G02 | Pass for the declared page-session scope. R6 reproduced all positive controls, the live lifecycle fixture matched the browser and server oracles, and floor-plan application reproduced pending requests. Worker and OOPIF requests remain outside this coverage. |
| D-G03 | Partial. The live build-bound frame and phase series produced the expected PASS and FAIL controls. Real-workload runtime build proofs and the separate registered application CPU series remain open. |
| D-G04 | Partial. The frozen local WebGL trace series passed. The full live scoped-profile recovery matrix remains open. |
| D-G05 | Partial. The original large snapshot reruns, fresh six allocation passes, fresh six heap triples and representative historical retention path reached public MCP. Fresh different-project and saturation controls remain open. |
| D-G06 | Pass for the measured package scope. The same bytes passed full Windows and Linux consumer acceptance. Host-specific Codex/OpenCode dispatch claims remain conditional. |
| D-G07 | Partial. The catalog and local WebGL pilot ran. The physical-host measurement lease and full workload ablations remain open. |
| D-G08 | Partial. The original 302-marker route yielded a bounded native trace with category discovery and Perfetto import. The complete route capture, frozen assets, two-marker benchmark and pixel-parity oracle remain open. |
| D-G09 | Partial. Both floor-plan application archives, timing series, allocations and scoped independent parity were verified. The dedicated PDF worker prevents final runtime build attestation. CPU and retention controls remain open. |
| D-G10 | Partial. Both pinned scans ran with one manually dispositioned SDK finding. The custom local MCP handler control passed. Independent review and rerunning the suites against the release candidate remain open. |
| D-G11 | Partial. Live Worker inventory and graphics configuration ran in the browser test. The Wasm fixture retained explicit unsupported coverage. Worker profiles, GPU counters and application parity remain open. |
| D-G12 | Partial. The R11 offline control and paired hosted C34 benchmark preserve native negative and inconclusive verdicts. Broader workload coverage and a billed-cost comparison remain open. |
