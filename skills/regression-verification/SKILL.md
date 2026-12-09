---
name: regression-verification
description: Verify two saved Agentic Debugger experiment arms against criteria registered before measurement. Use to produce an authoritative acceptance verdict with immutable evidence refs.
---

Run `node <runner-path> regression-verification --input <json> --store <owner-store>`. Provide the registered `criteriaRef` and ordered `baselineRunIds` and `currentRunIds`. The owner store must allow the comparison and verification records to be written.

Get the runner path from `agentic-debugger skills`. On a tool-only host, use `debug_compare` with the same registered reference and ordered runs, then `debug_verify` with the returned comparison ID and criteria reference. Inspect the returned verification ID in the context of a participating run. Register the criteria with `debug_criteria` before collecting attempts. An amended plan requires its own registered experiment.

For typed phase and frame measurements, choose supported metric IDs such as `phase.<id>.duration.median` and `frame.raf.interval.p95` from the server's metric catalog when registering the plan. Use the same typed workload and capture profile on both arms. For compact evidence, call `debug_inspect` with the returned verification ID and `detail: "compact"`.

Use the server result and evidence IDs for conclusions. Explain any missing source, invalid arm or functional failure in the reported scope. Preserve the authoritative verdict when adding the diagnostic interpretation.
