# R10 AD-21 reproduction

The runner prepares two synthetic cases with real local MCP stdio and the checked-in AD-20 workflow. It requires no browser. With no `--codex` argument it prepares the packets, validates the verdicts and records the model slots as unrun. With `--codex`, the supplied executable uses its existing authenticated session to run the preregistered hosted pilot.

```powershell
npm.cmd ci
npm.cmd test
node research/R10/run.mjs artifacts/R10
node research/R10/run.mjs artifacts/R10 --codex (Get-Command codex.exe).Source
node research/R10/summarize.mjs research/R10/result-win-x64.json research/R10
```

The final argument to the summarizer optionally enables the post-hoc reference sensitivity based on the exact retained packets. [Protocol](protocol.md), [design and oracle](design.json), [prompt](prompt.md), [routine packet](packet-routine.json), [ambiguous packet](packet-ambiguous.json), results. Raw provider output is not part of the archive. Every scheduled slot in the result has its recorded status and every attempted slot includes normalized host telemetry where available.

AD-23 uses the published ambiguous packet as a common synthetic first pass and compares self-review replay to an independently framed review. The optional CLI path runs six isolated requests. The offline invocation checks the protocol and records the intended schedule without model requests.

```powershell
node research/R10/run-review.mjs artifacts/R10-review
node research/R10/run-review.mjs artifacts/R10-review --codex (Get-Command codex.exe).Source
```

[Review protocol](review-protocol.md), [review design and oracle](review-design.json), review results.
