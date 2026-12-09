# PAGE-CAPABILITIES · proposed AD-54

Implemented on (archived privately), a descendant of the assigned (archived privately) base. D0 recorded this package as open. The existing AD-26 document tracker supplies route epochs and document identity. TRACE-RELIABILITY supplies baseline and scoped trace profiles.

The old page association parser required a title-dependent text suffix. The installed DevTools MCP 1.14.0 supports `--experimentalStructuredContent` with `pages[].id` and `pages[].url`, so the adapter now binds the single owned blank tab before application navigation. The old DOM result added an undeclared `total` field above 100 matches, which the strict MCP output schema rejected. This identifies a concrete local failure path for the reported symptom. The historical floor-plan application failure was not replayed.

- `debug_capabilities`, its resource, and `doctor` report policy, prerequisites and session availability per view. An unowned session returns `SESSION_NOT_FOUND`. A changing or closed owned page returns `STALE_PAGE`. Incompatible native data, budget exhaustion and unexpected failures have separate error codes.
- DOM reads only the main document's light DOM, capped at 4,096 visited elements and 100 rows. Output includes standard tag names, normalized input types and short positional selectors when available. `url` now carries the origin only. Page-supplied IDs, test IDs, role strings, text, form values, URLs with paths or queries, and cookies are omitted. The catalog consumer assertion now identifies its search input by tag and normalized type.
- Start the server with `--allow-page-screenshot <origin>` and explicitly call `debug_page` with `view: "screenshot"` on an owned session. The JPEG uses a viewport clip up to 800 × 600 CSS pixels and a 512 KiB file cap. MCP returns metadata and a store-relative owner-local path. One private file is retained per session and replaced on a successful new capture. Session close removes the profile and image. The image can contain private rendered content, including embedded frames.

| Acceptance | Result |
| --- | --- |
| PAGE-01 · Live DOM query and backend association | Partial. Verified the pinned 1.14.0 stdio handshake and advertised list/trace schemas. Checked the structured page reply shape against installed source and exercised it with fixtures. The live titleless fixture, real `list_pages` reply and floor-plan application query remain open. |
| PAGE-02 · Lifecycle negatives and read-only scope | Partial. The real debugger stdio rejected unowned and read-only requests. The CDP fixture rejected a route change during a read. Live route, closure and tab association checks remain open. |
| PAGE-03 · Screenshot authorization and supported capture | Partial. The real stdio endpoint returned `UNSUPPORTED_CAPABILITY` with screenshot policy disabled. Fixtures verified exact-origin discovery, clip arguments, byte rejection and the owner-local write. Actual Chrome JPEG capture remains unverified. |
| PAGE-04 · Default privacy, response budget and cleanup | Partial. Fixtures covered field exclusion, row and scan caps, malformed replies, the 32 KiB envelope, 0600 file permissions on Linux, and staging cleanup after a stale read. Live session cleanup remains open. |

The approved inputs contained neither a Chrome executable for this check nor the exact floor-plan application project or archives. The live test is skipped when Chrome is absent and can use an approved executable via `AGENTIC_DEBUGGER_PAGE_TEST_CHROME`.

Explicit page screenshots are independent of baseline and trace capture. Baseline and scoped CDP profiles do not request these images. Existing `standard` and `extended` traces still use the pinned upstream trace starter, which enables its own screenshot category and exposes no disable parameter. A screenshot-free guarantee for those legacy profiles remains open.

## Verification

- Node 24.23.0 on Linux x64. The installed DevTools MCP answered the offline stdio handshake as 1.14.0 and exposed the expected input schemas for `list_pages`, `performance_start_trace` and `performance_stop_trace`. Offline `doctor` reported Chrome missing and the expected page policy.
- The server build and `node --test packages/server/test/{page-diagnostics,documents,audit}.test.mjs` passed with 15 passed and one live Chrome skip.
- The CLI accepted exact-origin screenshot policy and rejected an origin argument containing a path. The consumer verifier script passed `node --check`. Its live run requires Chrome.
- The first full run overlapped a server rebuild and reported three heap stdio connection closures. A standalone final `npm test` exited 0 with 146 passed, two Chrome-dependent skips and zero failures. Final whitespace and diff review passed. Changes are unstaged.
