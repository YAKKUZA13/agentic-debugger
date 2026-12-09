# PHASE-METRICS · AD-51

Implemented against (archived privately), which includes CONTRACTS, BUILD-IDENTITY, NET-COVERAGE and FRAME-METRICS after the AD-36–38 base.

Scenario v2 declares up to 16 ordered phases and 1–20 iterations. Each existing step ID belongs to one phase. The phase list and each phase’s `stepIds` determine execution order. Each iteration runs the declared phases in order. Supported kinds are `setup`, `readiness`, `workload`, `settle`, and `finalize`. Scenario assertions run after the iteration sequence. Record, replay and campaign use the same executor. A replay repetition is a new run with its own iteration sequence. Campaign preflight and warmups precede evidence collection. Scenario v1 retains its original execution order and timing.

Use `debug_query` with `queryId: "scenario.phases"` and `parameters.level` of `step`, `phase`, `cycle` or `scenario`. Filter by `phaseId`, `stepId` or one-based `iteration` as applicable. Follow `nextCursor` for additional rows. Rows expose run-relative monotonic boundaries, status, duration where completed successfully, and evidence references. Declare public-safe identifiers. Action arguments, selectors, fill values and assertion contents stay private.

Step duration measures the declared operation. Phase duration sums its step durations. Cycle duration sums workload phases, excluding the other phase kinds and observer checkpoints. Full scenario duration runs from the first stage through the final assertions and includes declared non-workload stages. Browser reset, warmups, the post-scenario capture settle, finalization and job polling fall outside that full window. Summaries over a single step or phase ID, or over cycles, report count, median, nearest-rank p95, max, first and last, and for repeated samples the last-minus-first delta and ordinary least-squares slope in ms per iteration. Partial runs retain diagnostic rows. Failed or incomplete scopes cannot supply eligible duration criteria.

The catalog registers `scenario.duration` and `phase.<phaseId>.duration.median` for phase-aware runs. The criteria hash binds phase order, step memberships, iteration count and definition version. Comparison also requires matching scenario hashes and the existing functional and build checks. The duration source is independent of network coverage.

| Gate | Actual verification |
| --- | --- |
| PHASE-01 | A deterministic independent-clock fixture paged all 60 steps across ten load/interact/unload iterations and matched each boundary and duration. Phase distribution and cycle totals matched the oracle. The fixture separately exercised readiness, observer checkpoint, and out-of-window time. |
| PHASE-02 | Fixture controls rejected missing and duplicate step assignments, missing stored observation evidence, and comparison after a phase step-order change. Timeout, cancellation, a failed step, and a failed assertion preserved available rows and withheld eligible values. |
| PHASE-03 | Public stdio MCP registration, query, comparison, and verification passed both registered duration criteria using saved fixture attempts with partial network coverage and fixture build bindings. |
| PHASE-04 | Open. The approved input directory and repository lack the floor-plan application worktrees and authorized model inputs for the 5+5 reproduction. The offline prerequisite check also reported Chrome missing. Live record/replay/campaign capture remains unverified on this host. |

`npm test` built both packages and reported 108 passed, zero failed, and one existing opt-in live Chrome test skipped. Reviewed the final diff with `git diff --check`. Changes are unstaged.
