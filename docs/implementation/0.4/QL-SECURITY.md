# QL-SECURITY (AD-35)

Repository-only defensive review for specification §8, QLS-01–05. Reviewed the working changes against HEAD (archived privately) (tree (archived privately)). Base (archived privately) added AD-36 performance research and AD-37/38 CPU-correlated TypeScript heuristics. The historical AD-36 pack and results cover performance queries and provide no official security-suite or MCP handler coverage evidence.

## Findings and disposition

Manual source triage by the implementation author. Severity describes the reviewed flow. Independent disposition and release sign-off remain open.

| Location | Flow and impact | Disposition |
|---|---|---|
| `browser.mjs`, `getWebMcpDiagnostics` | In an owner-enabled legacy WebMCP session, page-supplied annotations with a positive read-only hint could pass despite explicit conflicting flags. Uniqueness was evaluated after filtering by the hint, and the optional second call lacked a fresh origin check. A diagnostic read could execute a page action outside its intended read-only scope. Medium, high confidence in the source flow. | Fixed. Require a unique same-origin, main-window registration before checking hints, reject conflicting flags and recheck origin before lookup for each invocation. Positive and negative browser-realm fixtures assert call counts. |
| `application-diagnostics.mjs`, `toolsFor` | The scoped adapter accepted a registration that combined `readOnly: true` with `readOnlyHint: false`, even though the public operation promises an approved read. The flow requires the owner's exact origin, backend and name approval. Medium, high confidence in the source flow. | Fixed. Conflicting hints now exclude the registration from both discovery and dispatch eligibility. The scoped adapter fixture verifies the exclusion. |

Source review covered MCP stdio registration, strict Zod validation and dispatch, read-only policy, artifact IDs and path guards, source-map containment, gzip bounds and trace hashes, raw export opt-in, audit field projection, and heap/static result scoping. Reviewed launch boundaries for Chrome, DevTools, Perfetto and skills, plus the AD-36 runner's owner-provided executable and extraction of its locally generated Git archive. The browser origin check covers managed main-frame navigations. Page subresources, worker networking and application behavior require separate runtime evidence. Page annotations are self-reported, so an approved tool's behavior still depends on the approved application.

## Acceptance and verification

| Criterion | Status |
|---|---|
| QLS-01 | Open. Target bundle is 2.27.6 or an owner-approved compatible pin. `command -v codeql` found no executable and the repository search found the AD-36 query-pack directory. An approved executable and license eligibility were unavailable for verification. Executable digest, installed packs and runtime help are unverified. |
| QLS-02 | Blocked by QLS-01. No JS/TS database, official default or `ai` suite result, or SARIF. No CI scan was run. |
| QLS-03 | Partial. Findings above are from source review. Local stdio exercises actual registration and Zod dispatch with forbidden origin, invalid arguments and oversized input. It also checks read-only denial of browser connect, application reads and raw export. Local adapter fixtures cover annotation checks, ambiguous registrations, origin changes and stale references. Live Chrome permission checks were skipped by the focused suite. |
| QLS-04 | Open. Local fixtures verify runtime behavior. Default vs `ai` model recognition through actual SDK registration and Zod, positive and negative taint controls, and any need for a custom model require the pinned scanner. |
| QLS-05 | Partial. Manual findings are dispositioned above and have local regression coverage. Independent triage and the pinned rerun on final release source are outstanding. Zero unresolved critical/high findings cannot be established and D-G10 remains open. |

Focused application and page diagnostics tests passed with Node 24.23.0 (13 passed, one live Chrome test skipped). The full `npm test` rerun passed (162 passed, two live Chrome tests skipped). The first run passed 161 and failed one existing Perfetto timeout fixture. Because `/tmp` was read-only, tests used a temporary directory under the checkout. The fixture uses an extensionless CommonJS script, so the rerun set a CommonJS package scope in that temporary directory. The isolated fixture and full rerun passed with that setup. Final `git diff --check` passed.
