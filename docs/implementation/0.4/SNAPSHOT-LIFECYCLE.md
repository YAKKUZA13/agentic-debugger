# SNAPSHOT-LIFECYCLE · AD-49

Implemented against (archived privately), which descends from the selected AD-36/37/38 base. The existing AD-16 protocol supplied snapshot checkpoints and main-isolate identity. HEAP-SCALE supplied per-stage analysis eligibility and aggregate replay. ALLOC-RECOVERY supplied the neighboring sampling lifecycle.

`debug_memory three-snapshots` accepts typed `prepare`, `readiness`, and `postCleanup` fields. The gates sample bounded predicates through a declared stability window. The optional app counter compares an owner-selected element's `data-ad-memory-count` to an exact nonnegative integer. The pre-S0 gate follows reset and preparation. The pre-S2 gate follows cleanup actions, assertions, and settle. Existing requests can omit the new gates. Cleanup assertions are required when the request omits the post-cleanup gate. A document or isolate change stops the capture and preserves any completed stages.

The private manifest records the normalized plan before capture, plus phase clocks, completed load count, snapshot timestamps, digests, namespace and analysis eligibility at checkpoint time. The public read and bundled skill return compact metadata and artifact references. Offline analysis can resume from saved stages. A new live triple requires a new capture. Snapshot collection can trigger GC, and explicit GC provides no reclamation guarantee. Main-isolate heap evidence covers neither Worker retention nor GPU memory. Heap capture is intended for a separate diagnostic pass from workload timing.

| Criterion | Result |
| --- | --- |
| SNAP-01 | Partial. Three independent local CDP/store fixture triples observed delayed readiness before S0 and preserved one namespace per triple. Missing readiness timed out before the first snapshot. Live browser readiness remains open. |
| SNAP-02 | Partial. Local 10- and 20-cycle fixtures exercised both GC policies, cleanup action failure, retained listeners, a bounded intentional cache, and a successful repeat with corrected cleanup. The fixture oracle observes app state and command ordering. It provides no live heap effect measurement. |
| SNAP-03 | Partial. Local fixtures injected cancellation and limit failures at all nine lifecycle boundaries, retained only completed stages and reopened the partial artifacts in a read-only service. Existing memory tests exercise in-flight snapshot abort and overflow. Native interruption and resource behavior remain open. |
| SNAP-04 | Open. The approved inputs lacked floor-plan application projects and exact data, and the CLI reported Chrome missing. Same-project and different-project cycles, 10/20 live measurements and a separate undo-cap-60 experiment were not run. |
| SNAP-05 | Partial. The native service path and bundled workflow adapter were exercised with local fixtures. Coverage includes exact forwarded inputs, private normalized plans, compact public references and offline inspection. Installed live browser execution remains open. |

The read-only stdio handshake and `tools/list` advertised all three lifecycle fields as optional. `doctor` confirmed Chrome was unavailable and the pinned DevTools MCP 1.14.0 was available.

On Linux with Node 24.23.0, `npm test` with the workspace scratch directory as `TMPDIR` exited 0 with 137 passed, one existing live-Chrome test skipped, and zero failures. The final diff was reviewed and passed whitespace checks. All changes remain unstaged.
