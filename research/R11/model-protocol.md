# R11 hosted verification pilot protocol

This is one exploratory pair for the AD-20/R11 workflow. The deterministic four-workflow comparison remains in [the main R11 protocol](protocol.md). The hosted pair covers registered verification alone.

The fixture uses the [C34 immutable plan](../C34/run.mjs) and predefined normalized evidence. Each arm registers an identical fresh plan through public stdio MCP before it receives one baseline attempt with a 100 ms network request and one current attempt with a 98 ms request. CPU coverage is unavailable. The fresh arm stores and registration/run IDs are distinct. No browser, application connection, user workload, or raw artifact is involved.

| Field | Paired pilot |
| --- | --- |
| Arms and order | Text-only, then script-first, one fresh session each, no retry |
| Host | Same local Codex CLI, hosted OpenAI provider, requested gpt-6.2-sol by default, reasoning effort low |
| Bounds | 75 s per host session, 8 s MCP startup, 12 s per tool, 10 s for the fixed workflow script, 1 MiB host stdout/stderr per stream |
| Common inputs | Same task and JSON answer shape, matching criteria hash and evidence semantics, independent arm-specific IDs |
| Text-only route | The installed public stdio tools debug_compare, debug_status, debug_verify, debug_status, debug_inspect. Polling may repeat. |
| Script-first route | One argument-free research bridge tool executes the existing skills/run.mjs regression-verification script. It uses the corresponding public stdio tools itself. |
| Host isolation | Ephemeral read-only Codex sessions, no user config, shell or web search. Tool allowlists constrain model-visible interfaces to the specified route. |
| Observations | Actual CLI output, tool events, resolved saved verification, reported native host usage and end-to-end wall time |

The runner fixes the arm order and records it as a limitation. Each prompt states the route instructions, all input IDs and the same requested decision and evidence. The script arm's single tool declaration and the text arm's published tool schemas are part of the treatment. A result cannot attribute differences to prompt prose, orchestration, caching or tool declaration bytes individually. The bridge is an experiment transport. It accepts a single call using its prepared inputs, applies a time and output cap, and passes through the production script result.

The grader resolves the submitted verification ID in that arm's store. It checks matching immutable registration and attempt IDs, expected successful model-visible tool order, acceptance fail, CPU inconclusive, and relative network delta −0.02. Both distinct artifact IDs from the saved network check must match the submitted set. It reports native input/output/cache/reasoning counters when available and retains unavailable fields. A complete experimental pair requires both grades and real host usage. The runner captures failed attempts and does not infer a comparison when either arm is incomplete. A single pair gives no effect estimate or generalizable token-saving claim. Native host token counts include context and tool declarations.

Build with npm.cmd run build --workspace @yakkuza13/agentic-debugger on Windows. The default local command exercises both real stdio routes with no model or authentication. Pass --codex with a trusted Codex executable and an owner-approved authenticated host to execute both exploratory hosted attempts.

~~~powershell
node research/R11/model-pilot.mjs
node research/R11/model-pilot.mjs --codex (Get-Command codex).Source
~~~

Keep the private store directories under the ignored artifacts output. The result contains synthetic identifiers, aggregate counts, typed outcomes and hashes of raw host streams. The host command reads explicit opt-in settings and uses native usage accounting from AD-12. [Codex configuration reference](https://learn.chatgpt.com/docs/config-file/config-reference)
