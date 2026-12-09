# FINAL-RELEASE · Agentic Debugger v0.4

The [live acceptance follow-up](LIVE-ACCEPTANCE.md) records the current Windows/Linux development candidate and the remaining release gates. This file records the earlier Linux offline validation.

**Decision. Linux x64 offline development package verified. Hold RC promotion, the 0.4.0 version bump and publication.** The exact work package is FINAL-RELEASE (proposed AD-56), specified in §§3, 10.1–10.2 and 11–11.1. The selected spec SHA-256 is `8f5598f1bd878cd837cf480f16239740cf5a2fc9580046c6c9472783acba31f1`. The [machine-readable gate matrix](acceptance.json) records the disposition and task evidence for all twelve gates.

## Integrated source and package

- Tested package source commit (archived privately), tree (archived privately), lockfile SHA-256 `a9933b8f9380c4fdf31847571a587e737301935fa05f9d99bb384562645a9043`. The supplied (archived privately) base is an ancestor and already includes AD-36 backend research and AD-37/38 TypeScript CPU correlation. No branches were merged during this audit. The unstaged verifier and report changes sit on top of that commit and are outside the archive.
- Local archive local run output, **206,287 bytes**, SHA-256 `d64e51b26ad6a33cdfdaed0c66f7f7218865db4092a38ad53fa0a6153e22455d`. Built with Node 24.23.0, npm 11.21.3 and TypeScript 6.0.3. The 71 entries include the three evidence schemas, CLI, runtime dependency pins and all four skills. The schemas matched the source bytes and parsed as JSON. Both READMEs decoded as UTF-8, contained no replacement placeholders and named registered tools. Doctor reported DevTools MCP 1.14.0 available, Chrome missing and pinned Perfetto 59.1 missing.
- Compared with the 0.3 evidence base, the integrated tree adds bounded Network lifecycle accounting, registered frame and phase checks, run/build binding, trace recovery, large-heap paging, allocation recovery, snapshot readiness, checked symbols and installed workflows. The later tasks also add scoped Worker/graphics inventory, app parity and evidence joins. The per-task reports in the matrix give their positive and negative controls and the remaining conditions for acceptance. No runtime source, dependency pins or package version changed during FINAL-RELEASE.

## Verification

- `npm test`: exit 0, 167 passed, 2 skipped, 0 failed out of 169. The skips were the live Chrome page/screenshot and static CPU correlation tests. The first run overlapped a prepack rebuild and lost generated modules during execution. The dedicated rerun ran with no concurrent build.
- `npm pack --workspace @yakkuza13/agentic-debugger --json --pack-destination artifacts/final-release`: exit 0 with the provisioned offline npm cache. The first installed consumer run failed because its expected tool list omitted the already-integrated `debug_import_attestation` from APP-ASSERTIONS. The verifier now requires that tool by name and retains strict equality for tool and resource descriptors.
- `npm run verify:mcp -- --handshake-only` with `AGENTIC_DEBUGGER_ARCHIVE` set to the exact archive above and the provisioned offline cache: exit 0 after the verifier fix. Fresh npm install from that archive and pinned graph, CLI shim, skills, doctor probe, initialize, 21 tools, four resources, capabilities and missing-Chrome/authorization controls passed. Four shipped workflows matched direct stdio on saved fixtures, including both partial snapshot stages and a saved authoritative `fail` verdict after reopening the store. Local logs and hashes are under local run output. The detailed installed run is local run output.
- Packed the private legacy `agentic-browser-debugger@0.1.0` SDK separately after the root build. A fresh consumer installed it offline and imported the public entry point, recorded a zero-valued measurement and checked the snapshot. The full browser-dependent consumer suite and a fresh old 0.3 package replay were unrun. Historical Evidence v1 and registered criteria compatibility use the current regression goldens. [Contracts](CONTRACTS.md) · [Metric verification](METRIC-VERIFY.md)

| Platform | Exact archive scope |
| --- | --- |
| Linux x64 | Offline install and saved evidence workflows verified with an independent npm project using the MCP CLI. Live no-SDK browser capture, Perfetto import and associated child-process cleanup remain open. |
| Windows x64 | Same-byte installation, workflows and browser checks unrun. |
| macOS | Unvalidated. |

With the approved dependency cache, install into a dedicated local npm project using `npm install --offline --ignore-scripts /absolute/path/to/yakkuza13-agentic-debugger-0.3.0-dev.0.tgz`, then run `npm exec --offline -- agentic-debugger doctor --offline --probe-mcp --store-dir <scratch>`. Compare the tarball digest before testing. The verifier uses the integrated lockfile to pin transitive packages for its isolated consumer. `sha256sum -c SHA256SUMS` passed from local run output for the local archives, pack manifests and verification outputs. The cross-platform release bundle remains open.

## Release gate summary

| Gate | Decision | Evidence and remaining gap |
| --- | --- | --- |
| D-G01 | Partial | Local identity, contracts and legacy goldens exercised. External task reconciliation, ownership sign-off and live discovery remain open. |
| D-G02 | Partial | HTTP 202 and pending/partial controls exercised on fixtures. Exact R6 browser replay across applicable profiles and floor-plan application request lifecycle remain open. |
| D-G03 | Partial | Registered metric inventory, build binding and independent fixture oracles exercised. Live frame/phase and build controls remain open. |
| D-G04 | Partial | Bounded stream, independent retained telemetry and fault/recovery fixtures exercised. Live scoped capture and pinned Perfetto series remain open. |
| D-G05 | Partial | Generated V8-format large triples, allocation transport/store, lifecycle and scoped references exercised. Real large snapshots, representative large retaining paths and collected allocation passes remain open. |
| D-G06 | Partial | Linux offline archive verified. Same bytes on Windows, live no-SDK capture, full cleanup and host-specific dispatch remain open. |
| D-G07 | Blocked | Historical paired controls were recomputed in OVERHEAD. No current exclusive measurement lease, approved browser or full ablation series. |
| D-G08 | Blocked | Neither exact map application workload and its inputs were available. AT-01–05 remain open. |
| D-G09 | Blocked | Authorized floor-plan application builds, model data and original heap artifacts were unavailable. P2B-01–07 remain open. |
| D-G10 | Blocked | Runtime privacy, authorization and integrity regressions exercised. Pinned CodeQL audit and independent triage on the final source are open. |
| D-G11 | Partial | Inventory, app parity, symbols and evidence-join controls exercised locally. Worker profiling, GPU timing, native/Wasm memory and real application parity remain open. |
| D-G12 | Partial | Offline fixture results and historical study scopes are indexed below. Hosted efficiency, cross-host/model benchmarks and validated CodeQL benefit remain open. |

The historical [0.3 outcomes](../0.3/final.md) keep their original scope. G01–G06 and G11–G12 gain fixture coverage where applicable and retain their open portions, including map application for G02–G04, unavailable historical B3 for G05 and live extended memory for G06. G07–G09 retain the controlled or measured outcomes and their existing external-validity and usage gaps. Historical G10 passed on different bytes and does not transfer to this archive. C29 recovery, C33 eligibility and C34 immutable criteria continue to have local regression coverage. C31 live SPA/BFCache scope remains partial.

CodeQL remains research-only for approved, lawfully obtained inputs. No approved pinned executable or licensed evaluation inputs were provisioned for a fresh scan or experiment. The historical AD-36 2.27.6 pilot and its fixed queries, the current offline TS fixtures and the local integrity checks leave both the required security audit and the R13 go/no-go for production CodeQL open. The existing TypeScript CPU correlation remains available as candidate evidence. [Backend](QL-BACKEND.md) · [Security](QL-SECURITY.md) · [R13](R13.md)

The historical [R6–R9 evidence](../0.3/final.md#исследования), local [observer-effect replay](OVERHEAD.md), [R11 dispatch record](HOSTED-EVAL.md), [delegation evaluation](SUBAGENT-EVAL.md), [R12 recovery](R12.md) and [R2 comparison plan](R2.md) document their attempts and limitations. No new live measurements, verified product fixes, confirmed served-model comparison or billing data were obtained for this release. D-G01–10 require closure before promotion in the specified scope. A narrower scope requires an explicit owner decision. The local development archive and its verification outputs remain in the workspace.
