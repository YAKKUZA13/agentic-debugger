# R9 · Evidence detail and compact views

Windows x64, Node 24.13.0. Both arms queried the same immutable held-out artifacts in a real read-only MCP session. The detailed arm used debug_inspect detail evidence. The compact arm queried the same run and artifact with detail compact. No model or live browser participated. Byte counts include the whole client result and text fallback.

| Fixture | Detailed bytes | Compact bytes | Required indicators recalled |
|---|---:|---:|---|
| Partial diagnostic report | 17,903 | 6,478 | Partial status, missing Perfetto coverage, candidate evidence and missing-evidence flags, network unit |
| Scoped comparison | 24,284 | 1,694 | Comparability, expected metric IDs, eligible sample count |
| Registered failure with missing CPU data | 2,587 | 1,428 | Exact fail verdict, native verdict, criteria hash and all check outcomes |

Every predeclared predicate agreed between the two views. A second compact call reproduced the same structured result and bytes in all three cases. This tests deterministic retention of those indicators. It provides no evidence about model accuracy, provider token use or live capture overhead.

The extra C38 control used a generated private raw gzip with 1,000,000 events and 20,000 normalized observations, including an observation exceeding the tool's individual row budget. The timeline result with a bounded observation reference was 1,952 bytes. The compact observation was 5,124 bytes. A detailed metrics page was 26,707 bytes. The large report returned in 8,307 bytes, its resource in 3,041 bytes, and the 20,000-node graph page in 3,854 bytes. Both exposed unavailable Perfetto coverage. Source data containing a private authorization canary stayed private. Cursor mismatch and noncanonical encodings were rejected by real tool calls.

[Runner](run-compression.mjs) and machine results. [Adaptive planner control](planner-report.md).

~~~powershell
npm.cmd ci
npm.cmd test
node research/R9/run-compression.mjs research/R9/compression-result-win-x64.json --stress
~~~
