# QL-CORRELATION · AD-38

Reconciled specification §8 QLC-01–06 and §9.6 R13 at (archived privately). Local commit (archived privately) supplied AD-36 backend research and AD-37/38 TypeScript candidates and CPU correlation. BUILD-IDENTITY and SYMBOLS supplied the attested index and checked resolver. QL-BACKEND and QL-QUERIES preserve a separate research importer and query evaluation. Tracker state was unavailable. [AD-37/38](../0.3/AD-37-38.md) · [SYMBOLS](SYMBOLS.md) · [QL-BACKEND](QL-BACKEND.md)

`debug_query` with `static.hotPaths` now requires checked local source resolution for build-bound captures even when the caller omits `symbolize`. Supply the approved workspace through `--source-map-dir`. The build pin must match the index digest, revision and origin. Each joined observation must come from the requested run's eligible native CPU window and reference its checksum-verified profile. Historical unpinned runs retain revision, origin, script digest and local map checks and return containment candidates without attested source anchors. Checked rows include the generated and source positions, source digests and function range. Runtime points use one-based lines and zero-based columns. Ranking chooses the strongest eligible observation in the window, breaking equal weights by observation ID. Rows explicitly describe function containment. The summary counts unmatched candidates and reports frame exclusions.

| Criterion | Result |
| --- | --- |
| QLC-01 | **Partial.** The offline TypeScript fixture expects precisely two mapped candidates in the hot function. Stdio and resolver controls cover a cold candidate passed as a possible callback, the same source and names in another module, wrong revision, changed script and map bytes, missing and ambiguous maps, wrong thread and clock, cross-run evidence and a missing raw profile ref. Reversing equal-weight observations preserved the entire first page and cursor digest. The fixtures cover containment only. Held-out CodeQL, exact allocation-site and modeled call-edge oracles remain open. |
| QLC-02 | **Open.** Offline doctor reported missing Chrome. The existing opt-in browser fixture was skipped. No two-case live runtime oracle, controlled intervention or parity measurements were produced. |
| QLC-03 | **Open.** Approved matching map application and floor-plan application sources and captures were unavailable. Local synthetic controls exercised allocation-shaped candidates without application-specific identifiers. |
| QLC-04 | **Verified for the local prototype.** Stdio checked the 32 KiB envelope, exercised byte-limited paging on 100 candidates and validated stable refs and cursor scope. The pinned fixture checks that raw samples, source text and private label canaries stay out of responses. Unmatched candidates are counted. Individual unmatched static rows and structured counterevidence paging remain open. |
| QLC-05 | **Open.** No approved local CodeQL executable or R13 trial inputs were provisioned. The local controls establish source and window matching behavior. They provide no R13 cost, accuracy or efficiency measurements. The backend remains optional. |
| QLC-06 | **Verified for static output.** The query returns candidate evidence and has no path into acceptance status. Verification of a candidate's effect, including resource retention and invalidation where relevant, still requires a controlled runtime experiment and functional checks. |

## Verification

- Focused static-performance, profile-symbols and build-identity tests passed with 7 passed and one opt-in Chrome test skipped.
- `npm test` passed on Linux with Node 24.23.0 and npm 11.21.3. All 167 runnable tests passed and two live Chrome tests were skipped. The run used a checkout-local `TMPDIR` with a CommonJS package scope for the existing extensionless Perfetto fixture.
- Reviewed the final diff and ran `git diff --check`. Changes remain unstaged.
