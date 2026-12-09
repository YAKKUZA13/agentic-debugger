---
name: allocation-pressure
description: Capture and inspect sampled JavaScript allocations with Agentic Debugger. Use to compare temporary allocation pressure or allocation sites in a repeatable owned browser workload.
---

Run `node <runner-path> allocation-pressure --input <json> --store <owner-store>`. Provide a saved `artifactId` or an authorized `url` and typed `scenario`, with optional `samplingInterval` and `inclusion`. Choose `minor-and-major` when the controlled question includes objects collected during the run, and keep the settings fixed across arms.

Get the runner path from `agentic-debugger skills`. On a tool-only host, check `cdpMemory`, connect the authorized page, call `debug_memory` with `mode: "sampling"`, and poll the job. Call `debug_memory` in `read` mode with the artifact ID, then close the owned session. The saved branch only reads the artifact.

Use the scoped sample estimator and sample count when interpreting differences. A separate heap lifecycle or compatible trace is required to evaluate retention or GC pauses. Preserve partial artifact IDs and recorded limits.
