# QL-QUERIES (AD-37)

Evaluated specification §8 QLQ-01–05 and the §10.1 QL-PACK control at (archived privately). Local history ties AD-37 to the TypeScript performance heuristics and AD-38 to CPU correlation in (archived privately). AD-36 supplied the two opt-in CodeQL pilot queries. Tracker state was unavailable. The QL-BACKEND follow-up supplies a bounded research importer and defers live integration. This task adds evaluation fixtures and preserves the existing rules, identifiers, query pack, and MCP behavior. [AD-37/38](../0.3/AD-37-38.md) · [QL-BACKEND](QL-BACKEND.md)

## Local held-out evaluation

The [oracle](../../../research/QL-QUERIES/oracle.json) was specified before evaluation on fixtures separate from the AD-36 pilot and AD-37 authoring regressions. Its SHA-256 is `755b59ed1790ee3c91836181c75ac9fe8c68c1b8750a30e06921469370b909e9`. The [test](../../../research/QL-QUERIES/held-out.test.mjs) compares candidate start lines with that oracle. Findings represent source patterns.

| TypeScript rule | TP | FP | FN | Precision | Recall | Known negatives | Unknown sites |
| --- | ---: | ---: | ---: | --- | --- | ---: | ---: |
| `render-loop-allocation` | 2 | 0 | 0 | 2/2 | 2/2 | 2 | 0 |
| `webgl-sync-readback` | 2 | 0 | 1 | 2/2 | 2/3 | 2 | 2 |
| `layout-read-after-write` | 2 | 0 | 0 | 2/2 | 2/2 | 2 | 0 |
| `listener-lifecycle` | 2 | 0 | 0 | 2/2 | 2/2 | 2 | 0 |

TypeScript analyzed three of five source fixtures. The malformed TypeScript file produced no candidates and the Vue SFC was outside the supported inputs. The readback rule missed the Canvas 2D `getImageData` positive. The unresolved parameter and two-hop alias were excluded from the scored denominator. A fixed lexical search for dotted `readPixels` calls found both known WebGL positives, the unrelated receiver, and both unknown sites. Its scored precision was 2/3 and recall 2/3. These are fixture counts with a single local oracle and give no estimate of production accuracy or runtime effect.

## Acceptance

| Criterion | Status and evidence |
| --- | --- |
| QLQ-01 | **Open, bounded no-go for pack expansion on this host.** The preserved CodeQL pack has a lexical constructor-in-loop query and a single-alias WebGL readback query. An ordinary loop is weaker evidence than a scheduled render callback. There is no third high-priority CodeQL query or CLI test execution. `command -v codeql` found no executable and the approved inputs supplied no licensed bundle. Local TypeScript controls exercise four priority families, including same-name, paired cleanup and ambiguous cases. |
| QLQ-02 | **Partial.** Frozen local TypeScript oracle and counts above. Held-out CodeQL precision, recall and extraction remain open. |
| QLQ-03 | **Partial.** Local coverage and lexical comparison above. The existing AD-36 Windows pilot records CodeQL 2.27.6 comparisons on its own corpus. Current CodeQL build and query timings, result bytes, disk, peak RSS and extraction inventory remain open. map application and floor-plan application inputs were unavailable. |
| QLQ-04 | **Partial.** Existing pack pins `codeql/javascript-all` to `3.0.2`, with Git tree `eed702a943ee37bfc96c20057517a50a34b6925d`. CodeQL dependency lock, native test pack, `.qlref` and expected rows verified by the pinned CLI remain open. The local importer rejected unknown query IDs, unexpected raw messages and out-of-scope locations. Live unsafe invocation controls remain open. |
| QLQ-05 | **Pass for existing scope.** Four local importer tests passed for the two historical IDs, including deterministic paging and incomplete extraction. The research importer runs independently of MCP and the task adds no package dependency or runtime path. |

## Verification

- `node --test research/QL-QUERIES/held-out.test.mjs` passed the held-out evaluation.
- `node --test research/QL-BACKEND/import-findings.test.mjs` passed all four importer tests.
- `npm test` exited 0 on Linux with Node 24.23.0 and npm 11.21.3. All 167 runnable tests passed and two live Chrome tests were skipped. The run used a checkout-local `TMPDIR` with a CommonJS package scope for the existing extensionless Perfetto fixture.
- Reviewed the final diff and checked whitespace. All changes remain unstaged.
