---
name: memory-three-snapshots
description: Inspect retained objects after a functional cleanup in an owned browser page. Use with Agentic Debugger to collect S0, S1 and S2 and compare bounded heap evidence.
---

Run `node <runner-path> memory-three-snapshots --input <json> --store <owner-store>`. Supply a saved `artifactId` or the authorized `url`, typed `load`, and inverse `cleanup` scenarios. Optional `repeats`, `gc`, and exact `matchClass` constrain the operation. Define the expected intentional cache and demonstrate that cleanup returns the app to its semantic baseline in the same document.

For a gated capture, supply `prepare` if setup actions are needed after the initial reset. Use `readiness` before S0 and `postCleanup` before S2. Each gate takes `predicates`, `timeoutMs`, and `stableMs`. Predicates use the scenario condition shapes (`visible`, `elementCount`, `textVisible`, `urlPath`, and `noPageErrors`). For an owner-approved app counter, an `appCounter` predicate gives a `locator` and an integer `value` that must match the selected element's `data-ad-memory-count` attribute. For example, a zero preview counter can be expressed as `{"kind":"appCounter","locator":{"testId":"preview-count"},"value":0}`. Include the expected undo or cache counter in the post-cleanup conditions when the app exposes it. Without a post-cleanup gate, the cleanup scenario requires assertions and uses its declared settle delay.

The owner store records the normalized plan before capture. The compact report returns its hash, gate status, and saved stage references. On failure, read the partial artifact to continue offline analysis of completed stages. Start a new capture for a new triple. Snapshot collection can itself trigger GC, and explicit GC does not guarantee reclamation. Collect these snapshots outside the main timing series.

Get the runner path from `agentic-debugger skills`. On a tool-only host, check `cdpMemory`, connect the owned page and submit `debug_memory` in `three-snapshots` mode. Poll the job and read the returned artifact. Compare S0→S1, S1→S2 and S0→S2 with `debug_memory` and preserve their dedicated same-namespace scope. Close the owned session. For an existing artifact begin at `read`.

An observed retained class is a hypothesis. Use the same-artifact `classes`, `instances`, `retainers` or same-namespace `survivors` modes for targeted follow-up. Check bounded-cache, incomplete cleanup and namespace alternatives before interpreting retention.

Use the saved-artifact method `v8-self-size-v1` for aggregate deltas. Check the stage's analysis eligibility before choosing an operation. The default analysis input limit is 24 MiB. The owner can pass `--large-heap-analysis` to the server or runner to allow up to 64 MiB per snapshot for this method. Graph queries use the pinned DevTools analyzer and its 24 MiB limit. For an unavailable comparison, preserve its stage references, continue with eligible pairs, and use the returned next step. Pass `nextCursor` back with the same query parameters to continue a page.
