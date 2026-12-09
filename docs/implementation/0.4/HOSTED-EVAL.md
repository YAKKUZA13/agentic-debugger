# HOSTED-EVAL

AD-33 with AD-12 and AD-24, specification §§9.1–9.2 and 9.5. Evaluated at (archived privately), a descendant of the requested base (archived privately) with HARNESS-DELIVERY already integrated.

## Dispatch and local verification

The historical hosted pair recorded an incomplete call event in each arm. The direct arm reached tool discovery in the server audit, but neither arm reached a recorded comparison or saved verification. The retained trace cannot distinguish host dispatch, tool declaration/schema, authorization and transport. The original cause and any hosted repair remain open. [Historical R11 report](../../../research/R11/model-report.md)

The [R11 evaluator](../../../research/R11/model-pilot.mjs) now uses the current C34 long-task criterion, which replaced the historical CPU criterion. It retains request/response byte counts from the trial audit and links accepted requests to finished jobs by parent span and job ID. It checks comparison and verification references, successful inspection, and the persisted verification in each fresh owned store. The grader checks the registration hash, run IDs and cited observations against the fixture oracle. A hosted completion also requires a completed model tool sequence. The short probe treats a rotated audit as insufficient evidence.

Ran `node research/R11/model-pilot.mjs --out artifacts/HOSTED-EVAL` on Linux x64 with Node v24.23.0. The final raw and graded result is local run output. Both arms passed the offline contract probe. The independently expected result was acceptance **fail**, long-task criterion **inconclusive**, and network change **−0.02** (100 ms to 98 ms, against a required decrease of at least 5%). Both saved IDs resolved with the two correct network observation references in their respective stores. The script bridge also rejected a repeated invocation.

| Local route | Underlying tool calls | Request argument bytes | Response envelope bytes |
| --- | ---: | ---: | ---: |
| Direct public MCP | 7 | 766 | 4,494 |
| Script-first, through the existing bridge | 7 | 766 | 4,505 |

Counts cover compare, verify, inspect and four status polls per route. They exclude fixture setup, protocol framing and the outer bridge. Model-visible counts and provider usage are unavailable for this run. The probe checks the production stdio path from requests to storage, with synthetic saved inputs and no browser or model.

## Matched hosted pilot preparation

Run the dispatch preflight in an authorized clean host before starting any study slots. Capture host discovery and approval or denial, exact schema and client/server versions, tool IDs and completion state, server audit and stored result. Stop for unresolved dispatch or authorization failure and retain that outcome. Compare the direct and script routes under identical permissions. The old one-pair runner is exploratory and does not execute this study schedule.

For each eligible task, run the three serial paired blocks below with independent sessions, stores and worktrees. A is one agent using public MCP and text instructions. B is one agent using the fixed skill over the same MCP operations with compact output. Keep the task objective, evidence access, requested model, effort, harness and server build, resource limits and cache policy fixed within a task. Record the served model when the host exposes it. Keep the oracle and prior answers outside both contexts.

| Task slot | Pair order by block | State |
| --- | --- | --- |
| Held-out routine synthetic performance task | AB, BA, AB | All six slots blocked pending an authorized host and frozen held-out input |
| Held-out ambiguous synthetic performance task | BA, AB, BA | All six slots blocked pending an authorized host and frozen held-out input |
| Authorized real performance workload | AB, BA, AB | All six slots blocked pending an authorized host and approved exact application build and workload |

This schedule counterbalances the synthetic blocks. Before launch, pin task, prompt, evidence and software hashes, the independent oracle, functional and metric thresholds, and equal per-pair time, tool and usage budgets. Include a healthy negative control. Preserve every slot, including denial, timeout and missing evidence, without replacement attempts. The C34 probe is a known fixture and does not fill a held-out slot.

For each slot, score exact references, verdict and abstention against the independent oracle and require an owned, resolvable authoritative verification in both routes before interpreting efficiency. Record elapsed time to diagnosis, model-visible calls, underlying audit calls and bytes, and per-check scores from the spec's 16-point Research Loop rubric. Apply the existing AD-12 parser to native host records for total and uncached input, output, reasoning, cache reads and writes, and context peak or compactions when reported. Keep missing counters null and cache accounting separate from billing. For fix tasks, independently rerun functional and performance criteria after the agent ends. Count verified fixes over all started slots and divide total comparable tokens across all attempts, including failures, by the number of verified fixes. The ratio is undefined with zero fixes and unavailable with incomplete token counts.

R2 remains open. On the same frozen workload, run the 0.3/0.4 product comparison with the same model and host, then compare with direct DevTools where capture coverage is comparable. Keep cross-model comparisons separate. No approved hosted session or exact real workload was available here, so there is no hosted efficiency estimate, verified fix rate or cross-version result. [AD-24 protocol](../../../research/AD-24/protocol.md)

## Regression verification

- `npm test` exited 0 with 167 passed and two skipped.
- `node --test packages/server/test/{host-usage,host-dispatch,audit,criteria}.test.mjs` exited 0 with 22 passed.
- Final `git diff --check` passed. No credential access or external execution was used.
