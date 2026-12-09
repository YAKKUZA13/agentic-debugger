# ADR 001 — Separate the stdio product from the browser package

Status: accepted for the local `0.2.0` candidate. Recorded 2026-12-07.

The official registry returned `agentic-debugger@1.0.0` and returned E404 for `agentic-browser-debugger` and `@yakkuza13/agentic-debugger`. The scoped name identifies the local candidate archive. Publishing under that scope requires a separate owner decision and confirmation of npm ownership.

The private root keeps the existing `agentic-browser-debugger@0.1.0` exports, source layout and zero runtime dependencies. Its tarball and isolated consumer still exercise JavaScript, TypeScript, catalog UI, native WebMCP, cancellation and three terrain application offline fixture rows. The npm workspace under `packages/server` packages the MCP CLI, its own Node runtime dependencies, compiled JavaScript, schemas, README and license notices.

Development and release smoke use Node 24. The npm CLI shim resolves the same executable on Windows and POSIX. The independent clean installation test installs the tarball in a temporary project and calls stdio tools from that project's SDK dependency.

The benchmark fixture stays in the source checkout. Release tarballs carry server runtime assets only. Framework consumers that import the original browser API keep their existing package contract.
