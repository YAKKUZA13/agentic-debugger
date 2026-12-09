---
name: cpu-hot-path
description: Capture or inspect CPU hot paths in an owned browser page with Agentic Debugger. Use when a typed scenario shows main-renderer work and the next step is weighted CPU attribution.
---

Use the shared `node <runner-path> cpu-hot-path --input <json> --store <owner-store>`. Provide either a saved `runId` or an authorized `url` and typed `scenario`, with optional `revision`. For a live session confirm the scenario reproduces the symptom and your run can safely collect a dedicated CPU profile.

Get the runner path from `agentic-debugger skills`. On a tool-only host, query `debug_capabilities` for `cdpCpu`, connect the owned page, call `debug_record` with `capture: "cpu"`, and poll its job. Query `cpu.topFunctions` on the run with `debug_query`, then close the owned session. A saved run only requires the query.

Use weighted samples and declared source coverage to pick a source hypothesis. Preserve the run ID and scoped evidence references. Request a separate, controlled intervention before making a causal or GPU claim.
