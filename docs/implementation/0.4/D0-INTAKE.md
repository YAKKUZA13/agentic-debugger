# D0-INTAKE · 0.4 baseline and task map

**Status: local inventory verified, coordination and live discovery partial.** The selected spec defines D0 in §0.1, the §3 backlog and D0 wave exit, and the D0 portion of D-G01. §4 assigns CT-01–04 to the separate CONTRACTS package. This record includes the task map and integration order in the single deliverable requested for D0.

| §0.1 item | Result |
| --- | --- |
| 1. Actual checkout, plans, prior work and criteria | Verified locally. Tracker IDs, assignees and current remote branch state are unverified because no authorized tracker snapshot or remote query was available. |
| 2. Canonical task map | Recorded below using stable keys. Historical IDs are references. Assignments and formal approval are open. |
| 3. Reconcile active work | AD-36/37/38 are already present in the integration base. Remaining criteria are mapped below. External work in progress is unconfirmed. |
| 4. Integration base and shared seams | Base and seams identified below. Common-file ownership awaits assignment. |
| 5. Tests, discovery, package and prior gates | Verified offline at HEAD. Live upstream discovery and current independent package installation remain open. |
| 6. Dispatch and independent review | The dependency order is recorded below. This assignment covers the intake record only. Independent review, owner sign-off and dispatch remain pending. |

## Checked baseline

- Initial `git status --porcelain=v2` was empty. `git rev-parse HEAD` returned (archived privately) (tree (archived privately)). `git worktree list --porcelain` showed one worktree on the historical development branch. Local `main`, the task branch, and cached `origin/main` and `origin/HEAD` all resolved to that commit. The selected spec SHA-256 is `8f5598f1bd878cd837cf480f16239740cf5a2fc9580046c6c9472783acba31f1`.
- Linux x64, Node 24.23.0, npm 11.21.3. The private root SDK is `agentic-browser-debugger@0.1.0` and the Node 24 stdio package is `@yakkuza13/agentic-debugger@0.3.0-dev.0`. Lockfile SHA-256 is `a9933b8f9380c4fdf31847571a587e737301935fa05f9d99bb384562645a9043`. Relevant pins include MCP client/server 2.4.0, DevTools MCP 1.14.0, Puppeteer Core 25.19.0, TypeScript 6.0.3, Ajv 8.20.0 and Zod 4.6.7.
- `npm test` with checkout-local `TMPDIR` exited 0 after building both packages. **90 tests, 89 passed, 1 skipped, 0 failed.** The skip was the opt-in live Chrome static-correlation test. Offline coverage included Evidence/legacy handling, criteria and eligibility, memory and trace failure paths, all nine static rules, and the stdio correlation integrity, scope and cursor controls.
- The built CLI answered a real offline stdio `initialize`, `tools/list`, `resources/list` and `debug_capabilities` in a fresh local store. Server identity was `agentic-debugger@0.3.0-dev.0`. All 20 tools had input and output schemas. SHA-256 of the UTF-8 `JSON.stringify(toolsListResult)` was `10567f42a9d98b045ebf5a52d5e7c9ee746027338ef94e4110e750043b6987f6`. Resources were `debug://capabilities`, `debug://index`, `debug://guide` and `debug://usage`.
- Offline `doctor` and MCP capabilities agreed on DevTools MCP 1.14.0 available, Chrome missing, Perfetto 59.1 missing and WebMCP disabled. Capabilities reported baseline, CDP trace and CPU unavailable, static performance disabled without an index, and CDP memory experimental despite Chrome being missing. Preserve that distinction between experimental support and host readiness in CT-03. No live CDP discovery or Perfetto version execution was possible in this configuration. The advertised input/output ceilings were 256/32 KiB.
- `npm pack --workspace @yakkuza13/agentic-debugger --dry-run --ignore-scripts --offline --json` with a checkout-local cache exited 0. The 43 entries included `package.json`, README, LICENSE, NOTICE and compiled `dist` with both Evidence schemas and the CLI entry point. The root `skills/` scripts were absent. This is a package file-list check. The initial log redirection to `/tmp` and initial dry run using the default npm cache hit read-only paths. Both were retried with checkout-local scratch paths.

## Existing work and evidence boundaries

- [AD-15](../0.3/AD-15.md), commit (archived privately), and the [upstream audit](../../coverage/upstream-contracts.md) document earlier browser/CDP discovery. [AD-24](../0.3/AD-24.md), commit (archived privately), supplies the synthetic C33 product comparison and two-turn Codex packet pilot. Its full held-out workload and cross-model evaluation are open.
- [AD-36](../0.3/AD-36.md), [AD-37/38](../0.3/AD-37-38.md), and their implementation arrived together in (archived privately) on top of the 0.3 merge (archived privately). The AD-36 Windows result compares two rules across TS, ESLint and CodeQL on authoring fixtures and an unlabeled repo corpus. Locally, `node research/AD-36/analyze-js.mjs typescript research/AD-36/fixtures` exited 0. An exact sorted rule/file/line comparison against the committed oracle matched all seven expected positions across three files and excluded all six negative and four out-of-scope controls. CodeQL and ESLint were not rerun. No timing or production precision claims follow from the local replay.
- AD-37 implements nine bounded local TS heuristics using `performance-rules.mjs`, `build-static-index.mjs` and `static-index.mjs`. AD-38 uses the existing `debug_query` entry point (`static.hotPaths`) and `static-correlation.mjs`. It requires an eligible full-window main-renderer CPU profile and passing workload. It gates on revision, origin, script hash and source location, checks companion map and original source when mapped, and ranks by sampled self weight with observation links and exclusions. Existing tests exercise stale build inputs and bounded paging. Correlation identifies candidates for intervention.
- [0.3 final gate ledger](../0.3/final.md) records G01–06 partial, G07–08 controlled passes, G09 measured-scope verification, G10 historical Windows/Linux package pass, and G11–12 partial. The B5 source proof belongs to its historical candidate. Useful local evidence includes R6 network/oracle discrepancy, R7 observer effect, R8 graph controls, C33/C34 eligibility and immutable verdict, C36 WebMCP and the R10/R11 bounded research pilots. D0 does not update historic gate statuses.
- The approved input directory and tracked sources did not provide the exact map application/floor-plan application projects, appendix benchmark archives, or raw large floor-plan application heaps. CodeQL was absent from PATH and no approved CLI/license configuration was supplied. Exact application acceptance, live browser checks, authorized CodeQL execution, hosted trials and measured efficiency claims remain open. Local fixtures retain their own scope.

## Canonical task map

Dependencies use full stable keys. D0 means `D0-INTAKE`. For every row, external tracker ID, branch and assignee are unverified. Local evidence below is on the checked integration base, and the only observed task branch is the intake branch above. Apply deltas to existing modules once owners are assigned.

| Stable key | Historical reference | Depends on | Local overlap and open criteria |
| --- | --- | --- | --- |
| D0-INTAKE | AD-15/24, active tasks | — | Current record. Approvals and live discovery open. |
| CONTRACTS | AD-11/27/40/47 | D0 | Evidence v1 and v2 projections exist. CT-01–04 await frozen contracts, negative controls, discovery and ownership. |
| NET-COVERAGE | AD-28/46 | CONTRACTS | One browser collector combines pending with dropped. R6 HTTP 202 discrepancy remains unexplained. NET-01–06 open. |
| FRAME-METRICS | AD-39 | CONTRACTS | Native frame windows and tail metrics pending. map application historical measurements were external. FRAME-01–05 open. |
| PHASE-METRICS | AD-51 | CONTRACTS | Scenario and job phases exist. Typed per-cycle intervals and independent oracle pending. PHASE-01–04 open. |
| BUILD-IDENTITY | AD-47 | CONTRACTS | Session/run revision labels and static script hashes exist. Per-run build digest, HMR and session rebind controls pending. BUILD-01–05 open. |
| METRIC-VERIFY | AD-40, AD-11/27 | CONTRACTS, NET-COVERAGE, FRAME-METRICS, PHASE-METRICS, BUILD-IDENTITY | C33/C34 and registered comparison exist. Unified definitions, eligibility and native frame/phase verdict pending. VERIFY-01–07 open. |
| TRACE-RELIABILITY | AD-41/08 | D0, CONTRACTS | Bounded CDP stream/Perfetto failure controls and AD-26 lifecycle work exist. Adaptive budgets, recovery and lifecycle replay pending. TRACE-01–06 open. |
| HEAP-SCALE | AD-44 | CONTRACTS | Capture 64 MiB versus analysis 24 MiB. Large real snapshots, bounded compare/paging and basic refs pending. HEAP-01–07 open. |
| ALLOC-RECOVERY | AD-45 | CONTRACTS | Main renderer sampling with 8 MiB raw sample limit. Stage-specific stop/normalize/store classification and collected-allocation controls pending. ALLOC-01–06 open. |
| SNAPSHOT-LIFECYCLE | AD-49 | CONTRACTS, ALLOC-RECOVERY seam | S0 follows prepare/load, S2 follows cleanup/assertions. Explicit readiness, stabilization and verified cleanup still needed. SNAP-01–05 open. |
| HEAP-RESOLVE | AD-48 | HEAP-SCALE | Existing classes/retainers queries. Owner-scoped reference resolution and privacy controls pending. HREF-01–04 open. |
| SYMBOLS | proposed AD-53 | BUILD-IDENTITY, CONTRACTS | Source maps and main CPU generated coordinates exist. Allocation/native resolution and expanded mapping negatives pending. SYM-01–05 open. |
| PAGE-CAPABILITIES | proposed AD-54 | D0 | `debug_page` and pinned DevTools policy exist. Scoped DOM/screenshot/discovery and real workload checks pending. PAGE-01–04 open. |
| HARNESS-DELIVERY | AD-52, proposed AD-55 | D0 | Current CLI/service and root script-first workflows exist. Package skill delivery and independent host discovery, denial and resume pending. HARNESS-01–07 open. |
| GRAPHICS-WORKER | AD-31/43/50 | CONTRACTS, TRACE-RELIABILITY, SYMBOLS | AD-10 renderer CPU and AD-16 memory are starting points. Separate Worker lifecycle, GPU quality and resource controls pending. GRAPH-01–08 open. |
| APP-ASSERTIONS | AD-42 | METRIC-VERIFY, BUILD-IDENTITY | Approved WebMCP reads exist. Typed parity and external attestation validation pending. APP-01–05 open. |
| EVIDENCE-JOIN | AD-32, AD-17/18/19 | CONTRACTS, implemented sources | Existing evidence graph/planner/app tools and CPU-to-static join. New typed, scoped joins, clock and build negatives pending. JOIN-01–06 open. |
| OVERHEAD | AD-30/09 | NET-COVERAGE, FRAME-METRICS, TRACE-RELIABILITY, HEAP-SCALE, ALLOC-RECOVERY profiles | R7 is bounded historical evidence. Full ablations and exclusive-machine measurements pending. OH-01–05 open. |
| MAP-ACCEPTANCE | AD-29 | NET-COVERAGE, FRAME-METRICS, METRIC-VERIFY, TRACE-RELIABILITY, BUILD-IDENTITY, OVERHEAD | Earlier two-marker and original 302-marker workloads are distinct. Exact projects and inputs unavailable. AT-01–05 open. |
| FLOOR-PLAN-ACCEPTANCE | new workload gate | HEAP-SCALE, ALLOC-RECOVERY, SNAPSHOT-LIFECYCLE, PHASE-METRICS, METRIC-VERIFY, BUILD-IDENTITY | Exact source/build and raw heaps unavailable. P2B-01–07 open. |
| QL-SECURITY | AD-35 | D0 | Separate final-revision security audit and coverage obligation. No audit executed in intake. QLS-01–05 open. |
| QL-BACKEND | AD-36 | D0, licensing preflight | Two-rule comparison and optional runtime boundary exist. QLB-01–05 still need legal/version preflight, reproducible pinned CLI, adapter/import negatives, Vue and extraction coverage, and broader resource costs. |
| QL-QUERIES | AD-37 | QL-BACKEND preflight | Nine TS heuristics and two AD-36 research QL queries overlap. QLQ-01–05 still need ≥3 prioritized pinned QL queries with per-rule controls, held-out oracle, measured extraction/resource scope, reproducibility and safe standalone findings import or a bounded no-go. |
| QL-CORRELATION | AD-38 | QL-QUERIES, SYMBOLS, BUILD-IDENTITY | Reuse CPU ranking, source-map checks and paging. QLC-01–06 still need held-out exact/approximate joins and permutation/clock controls, two live cases with independent oracle and intervention, verified-build real-workload evidence if available, import/privacy controls and R13. |
| HOSTED-EVAL | AD-33, AD-12/24 | HARNESS-DELIVERY, metric/skills contracts | R11/R2 partial. Controlled tool route comparisons and full held-out host/usage study pending. |
| SUBAGENT-EVAL | AD-34, AD-21/23 | reliable HOSTED-EVAL, compact evidence | R10 bounded comparison exists. Formal analysis-only delegation comparison pending. |
| FINAL-RELEASE | proposed AD-56 | all scoped gates | Historical B5 package proof. Integrated 0.4 release gates, identical tarball OS verification and final decision pending. |

R12 cross-host resume follows reliable host delivery and authorized host access. R2 formal product/model comparison follows equivalent workloads and usage contracts. R13 follows QL query/correlation evidence and compares runtime-only, uncorrelated static, correlated static and optionally lightweight TS under a frozen protocol. These research scopes remain open.

## Shared seams and integration order

| Source of truth at HEAD | Seam to assign in CONTRACTS |
| --- | --- |
| `mcp.mts` Zod definitions emit tool schemas and result/error/truncation alternatives. `jobs.mts`, `errors.mjs` and `service.mjs` drive execution. | One public schema/service integration owner. Keep existing clients compatible while separating job outcome, workload outcome and capability support. |
| `evidence/evidence-v1.schema.json`, `legacy-v1.schema.json` and readers in `evidence/`. `storage/store.mjs` persists v1 runs, artifacts and criteria integrity. | One evidence/store owner. Version coverage, per-run build identity, clock/window/source scope and artifact references while preserving immutable hashes and legacy reads. |
| `analysis/eligibility.mjs` registers exactly `network.duration.max`, `network.httpError.count` and `cpu.sample.weight`. Unknown IDs get `METRIC_DEFINITION_UNREGISTERED`. `analysis/criteria.mjs` uses immutable criteria and v2 comparisons. | One registry/criteria owner. Publish supported definitions or explicit unverifiability. Preserve v1 compare and enforce registered verdict semantics in v2. |
| `browser.mjs`, `scenario.mjs`, `trace-capture.mjs` and `perfetto.mjs` implement collection and lifecycle. `memory-contract.mjs`, `memory-capture.mjs` and `heap-analyzer.mjs` own current memory bounds and analysis. | Coordinate coverage/windows across collectors and trace recovery. Coordinate memory readiness, retention and stage failures at the capture-to-store seam. |
| `static-index.mjs` validates the v1 index. `cpu-profile.mjs` and `evidence/source-maps.mjs` supply anchors. `analysis/static-correlation.mjs` joins those to index findings. | Share build and symbol identity with BUILD-IDENTITY and SYMBOLS. Extend the existing bounded query path for approved imported findings if justified. Keep candidate evidence outside verdict calculation. |
| `packages/server/package.json`, root lockfile, CLI, runtime asset copy and root `skills/`. | One package/lockfile owner for reproducible delivery. Assign root docs integration with the package and API owners. |

Use (archived privately) as the observed integration base. Settle shared contracts first, with trace, heap, harness and offline research preparation on distinct seams. Land network/frame/phase/build and memory changes against those contracts before integrating verification and evidence joins. Run overhead before exact application acceptance with an exclusive measurement lease. Final release verification follows accepted scoped gates. D-G01 remains open pending CT-01–04, live discovery and independent acceptance.
