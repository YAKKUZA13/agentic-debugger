# CONTRACTS · Agentic Debugger 0.4

Scope is CT-01–04 (AD-11/27/40/47) from the owner's specification. The checkout included D0-INTAKE at (archived privately) above (archived privately), which already contains AD-36 backend research and AD-37/38 TypeScript heuristics with CPU correlation. The C33 eligibility and C34 immutable criteria paths remain the basis for v2 comparison.

| Criterion | Result | Evidence |
| --- | --- | --- |
| CT-01 | Verified with local goldens | The frozen measurement v1 JSON Schema and inferred TypeScript types cover definitions, assessments, coverage, run/phase/frame windows, build identity, job errors and private references. The existing Evidence v1 reader reproduces the checked-in legacy import golden. The C34 v2 decision matches the checked-in authoritative JSON, including its criteria hash. The existing stdio registration, comparison and readback tests verify criteria integrity and refusal of overrides. |
| CT-02 | Verified with local fixtures | Unknown metrics, unavailable sources, wrong units and methods, mismatched targets and clocks, incomplete windows and incorrect CPU sampling methods cannot supply eligible values for a verdict. |
| CT-03 | Verified offline. Live backend handshake open. | A real stdio client ran initialize, tools/list, resources/list, debug_capabilities and resources/read. The catalog declared the three registered metrics with unavailable local capture in the missing-Chrome fixture. Report-only IDs explicitly declared `not-verifiable` for v2. Both capability entry points returned the same catalog within the existing result budget. Offline doctor discovered installed DevTools MCP 1.14.0, missing Chrome and missing Perfetto with a 59.1 pin. |
| CT-04 | Partial | Proposed shared-file owners and handoffs are recorded below. Maintainer approval and named assignments are pending. |

## Contract decisions

- The discovery contract is `debug_capabilities.metricCatalog` and the equivalent `debug://capabilities` resource field. Its schema version is independent of each definition version and comparison schema version. Registered v1 definitions are `network.duration.max`, `network.httpError.count` and `cpu.sample.weight`. Capture profiles describe methods the server implements. Local capture status reflects host prerequisites, and each saved attempt still needs an eligible source and window.
- Legacy readers continue to validate the original schemas and content hashes. Existing v2 assessments retain their historical wire fields, including the method string in `estimator`. The catalog names the actual reduction. New collectors can use the separate measurement v1 contract. Stored evidence and criteria are read in their original form, so missing build identity or window proof stays missing.
- Build identity production and binding belong to BUILD-IDENTITY. Native frame and phase collection and additional verification definitions belong to FRAME-METRICS, PHASE-METRICS and METRIC-VERIFY. Live Chrome and Perfetto verification remains open on this host. The C34 historical golden is a local replay of published values. The actual map application and floor-plan application workloads were unavailable and their acceptance remains open.

## Shared-file ownership proposal

| Proposed integration owner | Common files and dependency handoff |
| --- | --- |
| CONTRACTS integration | Own the shared measurement schemas, public tool schemas in `mcp.mts`, and capability/service wiring in `service.mjs`. Collector teams coordinate edits through this owner. |
| METRIC-VERIFY | Own registry definitions, eligibility, comparison and criteria after CONTRACTS. Consume NET-COVERAGE, FRAME-METRICS, PHASE-METRICS and BUILD-IDENTITY outputs. |
| BUILD-IDENTITY | Own manifest/session binding and coordinate writes to `storage/store.mjs`, with criteria and campaign changes reviewed by METRIC-VERIFY. Existing artifact and criteria hashes remain authoritative. |
| NET-COVERAGE | Coordinate shared browser collector changes with FRAME-METRICS, PHASE-METRICS, TRACE-RELIABILITY and memory packages through CONTRACTS integration. |
| HARNESS-DELIVERY | Own package, lockfile, CLI, runtime asset delivery and root workflow docs, based on D0 and coordinated with the public schema owner. |

## Verification

- `npm test` on Node v24.23.0, Linux x64. Both builds succeeded, 92 tests passed and the existing live Chrome test was skipped.
- `node packages/server/dist/cli.mjs doctor --offline` exited successfully.
- `git diff --check` passed. Changes are unstaged.
