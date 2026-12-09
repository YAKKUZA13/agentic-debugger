# QL-BACKEND (AD-36)

Specification §8, QLB-01–05. Evaluated at (archived privately), descended from (archived privately). AD-36 supplied the comparison and two fixed performance queries. AD-37/38 already implemented the TypeScript index and build-scoped CPU correlation. The research import is separate from the TypeScript index format and has no MCP caller. [AD-36 pilot](../0.3/AD-36.md) · [AD-37/38 implementation](../0.3/AD-37-38.md)

**Decision.** Keep TypeScript for the existing patterns. Proceed with research-only import from an operator-approved, lawfully obtained sanitized export. Defer a live adapter and production integration pending license, capability and incremental value evidence.

## What the pilot establishes

The checked-in Windows result records CodeQL 2.27.6, TypeScript 6.0.3 and ESLint 10.16.0. It reports agreement on seven expected fixture locations, zero matches on six negative controls, and 31 candidates on the unlabeled repository corpus. The local historical commit exists and has 111 JS/TS paths, zero Vue SFCs and zero source maps. The tracked fixture oracle SHA-256 matches the historical record. The recorded corpus manifest SHA-256 is `2204827ec37e04be15b9106a80cab5f7dda19994f88501e20ff128f77a5924da`. Historical results

| Backend | Fresh median, 3 runs | Repeated median, 5 runs |
| --- | ---: | ---: |
| TypeScript | 481 ms | 147 ms |
| ESLint | 1,277 ms | 627 ms |
| CodeQL | 12,097 ms | 4,104 ms |

CodeQL fresh index median was 7,514 ms and 21,180,589 bytes. Repeated CodeQL included CLI startup and forced reevaluation on a reused database. The simpler analyzers repeated in-process. These are historical measurements for two lexical rules on one machine. The pilot inferred candidate agreement and did not inventory extractor coverage or measure model context savings, production precision, or interprocedural benefit.

## Import prototype

[import-findings.mjs](../../../research/QL-BACKEND/import-findings.mjs) accepts an operator-supplied absolute file path and exact SHA-256 of a reviewed JSON export. Approval pins the complete document, including revision, source-manifest digest, query version, pack digest, CLI version and declared extraction coverage. Those fields are exporter attestations. Independently verifying source bytes, extractor identity and license remains an operator prerequisite. The schema accepts the two historical query IDs, positive one-based half-open source ranges and related locations inside the declared extracted JS/TS files. It returns static candidates with requested/extracted counts, provenance and deterministic pagination. It caps input at 1 MiB, findings at 2,000 and pages at 100. Raw messages, snippets, absolute source paths and extra fields are rejected. The module reads one approved file and does not resolve source files or launch a process. Raw SARIF/BQRS conversion and relational queries are outside this prototype.

## Acceptance

| Criterion | Status and evidence |
| --- | --- |
| QLB-01 | Open. `command -v codeql` found no executable and the approved workspace inputs contain the historical pack, oracle and result. The historical version and pack pin cannot establish current executable/version/help, pack resolution or license eligibility. Only the repository and local synthetic fixtures were in scope. map application and floor-plan application were unavailable and their license scope is unverified. |
| QLB-02 | Partial historical evidence. AD-36 recorded repeated fixed-query agreement. No live fixed-query rerun or current exact executable/pack attestation. The local fixture pins its import bytes and checks deterministic replay using synthetic provenance and the historical oracle positions. Actual extracted files, fatal parse failures, Vue SFC coverage, generated/original source-map behavior, dependency availability, peak process RSS including JDK and fresh/reuse costs on a separate medium project remain open. |
| QLB-03 | Partial. Local controls reject missing approval, changed payload, symlink, invalid UTF-8/JSON, an unknown query, extra fields, traversal, locations outside extraction, and byte/row/page overages. A pre-aborted import rejects. Live missing/unlicensed CLI, source-root authorization, process timeout/cancellation, DB reuse and disk/process quota enforcement remain open because the prototype only imports. |
| QLB-04 | Pass at local package and workspace runtime scope. Offline npm pack dry run listed 71 files with the MCP CLI and no research importer, CodeQL payload or CodeQL dependency. Existing stdio static correlation passed without a CLI. |
| QLB-05 | Feasibility decision recorded above. The existing cost/coverage results favor TypeScript for the tested rules. Broader R13 benefit and licensed live CodeQL remain unverified. |

## Verification

Focused command `node --test research/QL-BACKEND/import-findings.test.mjs packages/server/test/static-performance.test.mjs` passed 6 tests with one live Chrome test skipped. Package manifest verified with `npm pack --workspace @yakkuza13/agentic-debugger --dry-run --ignore-scripts --offline --json`.

Full `npm test` on Linux with Node 24.23.0 passed 166 tests, with two live Chrome tests skipped. The suite used a checkout-local `TMPDIR` with a CommonJS package scope for the existing extensionless Perfetto fixture. Final diff review and whitespace checks passed. All changes remain unstaged.
