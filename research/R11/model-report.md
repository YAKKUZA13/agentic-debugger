# R11 hosted registered verification pilot

**PAIRED_PILOT_INCOMPLETE**. The authenticated run produced two fresh Codex turn results and native usage. Each host emitted one model-visible call event for its assigned tool. Neither arm reached comparison or verification in the prepared store. Both final answers gave an inconclusive acceptance and omitted a resolvable verification ID, so both failed the preregistered rubric.

| Hosted arm | Model-visible call | Saved comparison / verification | Native tokens input / cached read / output | Wall time |
| --- | --- | --- | --- | --- |
| Text-only | debug_compare, incomplete | 0 / 0 | 52,147 / 34,048 / 307 | 12.61 s |
| Script-first | run_registered_verification, incomplete | 0 / 0 | 48,395 / 32,000 / 195 | 10.27 s |

Codex CLI 0.174.0-alpha.17 ran the two fresh low-effort turns requesting gpt-6.2-sol. The host emitted usage and no resolved model identifier. Cache reads are included in input. The counts measure the failed hosted attempts. They give no evidence of a token saving for completed workflows. A concurrent local Linux acceptance run could share CPU resources, and the wall times are descriptive. No other authenticated experiment used the provider slot during the two attempts.

A post-run store check found the expected criteria registration in each arm. The hosted text arm also had a tools/list start and finish in the Agentic Debugger audit. Neither hosted arm appended a debug_compare request to that audit, and neither saved a comparison or verification. The captured structured result records incomplete host tool events. It retains hashes of the raw host streams, which cannot identify the precise tool-dispatch failure. Both host turns exited successfully and emitted no MCP startup or authentication failure flag. No second hosted attempt was made per the fixed protocol. The hosted comparison remains open.

The separate offline contract probe completed both MCP routes against the same immutable criteria and synthetic evidence. Each authoritative verdict was fail with network delta −0.02 and an inconclusive CPU check. Both routes used the same production operations, and the bridge rejected a second call. The deterministic four-workflow evidence is in the main R11 result.

- [Frozen protocol and commands](model-protocol.md)
- [Runner and research-only bridge](model-pilot.mjs)
- Hosted model attempts and native usage
- No-model contract probe
