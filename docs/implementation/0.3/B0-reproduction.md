# B0 baseline and reproduction

Status: **partial**. The baseline uses Windows x64 10.0.19045, Node 24.13.0, npm 11.6.2, Chrome 158.0.8127.108, DevTools MCP 1.14.0, and a binary with the official Perfetto 59.1 SHA-256 `3acc5aca1c764541033a82ba3bb0a47524b5c3c0aa194eea8d9a7b0cdb346bdc`. The tested source was (archived privately). The B0 reproduction commit changes only this plan and report plus the controlled fixture, runner, protocol, and measured result. No public API or evidence schema change.

## Source inventory

| Source | Availability and treatment |
| --- | --- |
| Runtime 0.2.0 and checkout | Available at the revision above. A fresh worktree proved `npm.cmd ci` exit 0 and `npm.cmd test` exit 0, 19/19, including builds, the v1 golden, evidence scope/cursors, comparison, storage, and job cancellation/recovery. Root private package remains 0.1.0, scoped server is 0.2.0. |
| 0.2 design spec and historical 0.1 ZIP | `agentic-debugger-mcp-spec.md` and `agentic-debugger-main.zip` unavailable after searching the repository, project tree, Desktop, Documents, and Downloads for the exact names. Git revision (archived privately) is available for historical source inspection. |
| `final.md` | Available from the current checkout as [0.2 acceptance](../final.md). The Q01–Q10 and C01–C12 entries there are historical evidence. |
| `benchmark-results.zip`, `benchmark-results2.zip`, `benchmark-results3.zip` | Exact archives unavailable in the searched locations. Two narrative HTML summaries were present in Downloads. The SHA-256 of `agentic-debugger-benchmark.html` is `2e0e60d374391b497c183a0d60a03107da4040a263ba31fa486bb2840fb85f23`; the SHA-256 of `agentic-debugger-benchmark-longread.html` is `c4f4c1bf78347b79b72a261a411abc93555057cc611107a4edd1075e48144501`. These are historical narratives. Primary manifests and complete raw attempts were unavailable. |
| Exact map application checkout and input dataset | Owner confirmed map application unavailable on this machine. Revision the recorded revision, the 302-marker map application workload, and original data/tiles remain open in the plan. The owner authorized other local applications. Use a scoped real consumer, such as terrain application, for separate validation. |

## Measured baseline

The [frozen protocol](../../../research/B0/protocol.md) specifies the measured arms and controls. The machine-readable results store all eight attempts, both raw rAF interval sets for the WebGL pilot, observed job phase timestamps, and hashes of private synthetic-fixture artifacts. The result SHA-256 is `2d7592e8c24542018d511cf409d641f67593aa2c10f6af425e83278e0aa8c304`.

| Observation | Outcome |
| --- | --- |
| F01 / AD-08, local WebGL pilot | Partial. One six-second workload completed at 1920×1080 with all 302 DOM markers on ANGLE D3D11 using AMD Radeon 610M. DevTools wrote the 3,435,178-byte gzip; SHA-256 `ee806be101b3dcc0b39f52ba31b9e6c3c9b4d52b076b29e148057dd105f4f299`. `debug_status` reported `import` near 16.25 s and `finalize` near 21.36 s from job acceptance; Perfetto coverage unavailable with `TIMEOUT`. The local failure occurred during import. The exact map application failure stage remains unverified. |
| F02 / AD-26 / reduced C31 | Reproduced. Static control completed, observing 2 long tasks, 11 Event Timing entries, and 2 LoAF. Oracle confirmed 100 native hash replacements on the second attempt. Both application assertions passed. The second run was partial with all three document observer sources unavailable, network/runtime complete, and markers insufficient for a verified Perfetto clock mapping. Old browser code increments the top document epoch on every main-frame Puppeteer `framenavigated` callback and declines to drain the observer when that number changes; the private manifest recorded the epoch-change condition. |
| F03 / AD-09 / R7 | Descriptive pilot only. Application rAF scheduling intervals had p95 4.3 ms in both fixed-order warmup and traced passes, 1,438 intervals each. One block with fixed ordering and a different workload provides no overhead estimate for map application or an accepted lightweight profile. |
| F04 / AD-11 / C33 | Reproduced. With intentionally missing Perfetto, two partial runs each had two complete network observations and passed both assertions. Reports measured `network.duration.max` of 131.762 and 135.033 ms. `debug_compare` marked that metric unavailable on both arms (n=0 per arm) because the whole-run status was partial. |
| F05 / AD-13/14/22 / reduced C29 | Reproduced the timeout class with a deliberately absent readiness selector. Two explicit 650 ms warmup attempts became terminal `TIMEOUT` at 1.20 s and 1.08 s including setup and polling; a known-ready control then completed. The runner made no automatic retry. Exact B2 long-timeout failure count and cause depend on missing archives and stand. |

The fully scoped 0.3 acceptance gates remain in the [delivery plan](plan.md). The local pilot is a single heavy capture and the SPA check covers one same-document path. Direct CDP capture, resource fault recovery, reload/OOPIF/BFCache, paired overhead, and the ten-run series belong to subsequent stages. Raw browser traces and screenshot-bearing payloads remain in the ignored fixture store. The checked-in result includes hashes and scoped numeric evidence only. Windows TypeScript compilation, `node --check`, and Code Guard deep ran on the new runner. Code Guard's direct npm shim dispatch failed with WinError 193 and the same analyzer completed via the local TypeScript entry point.

## Previous-release live consumer

`npm.cmd run verify:mcp` first returned exit 1 during offline package installation (`ENOTCACHED`, `@modelcontextprotocol/client` metadata). After warming npm metadata via a fresh online install of the locally packed archive in local run output, the same command with the installed Chrome and SHA-verified Perfetto paths returned exit 0. It verified the installed npm shim, MCP handshake, public schema, independent no-SDK catalog, C01–C03/C05/C07–C12, sanitized export, absence of owned processes after close, and offline read-only reuse. Largest MCP response was 11,610 bytes. C04 and C06 are additional standalone probes and were not repeated by this packed run. Linux and macOS were not retested at this stage.

The 63,495-byte baseline tarball SHA-256 is `db0948b2190aac698ec6e3455da3031897004b94edc165ecc7c261feadf6b1a3`. Hash of its local private local run output is `df24aa6830a0742e2351df2100dd084c9c1f159cafb67c56a402b17e0f5a96c4`.
