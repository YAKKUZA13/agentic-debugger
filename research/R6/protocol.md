# R6 telemetry completeness

## B0 contract audit portion

At the 0.2 revision with the audit script present, use a clean checkout, Node 24, locked npm modules, and a known local Chrome. Sequence `npm ci`, `npm test`, then the audit command. The first audit used Win x64 and Chrome 158.0.8127.108.

```bash
node research/R6/audit-contracts.mjs --chrome /path/to/chrome --output upstream-runtime.json
```

Use `--discovery-only` when no browser is available. This produces the same catalog sweep with browser and live call fields absent. Baseline product discovery is offline. Upstream discovery changes only the category and memory flags. Live probes use one owned loopback browser, a synthetic page, and the supported diagnostics opt-ins. Do not mix this run with timed workload measurements.

Declared expected observations are one successful `initialize` and `tools/list` per mode, the public schema for every discovered tool, and positive and negative call shape for selected integrations. The synthetic fixture must be observable through the managed tab. Start and stop a short trace, then record its artifact size and hash if written. Audit duplicate start and idle stop. Capture a clean fixture heap once, summarize it, then close it, with negative examples for a wrong target and missing file. For ordinary and diagnostic WebMCP categories, run discovery and the fixture-specific read if found, then test an unknown tool. Log actual return fields and explicit error text signals even if an upstream call fails. All optional outcomes lack coverage if the relevant method was never called.

Process-level timeouts limit discovery and calls. The experiment retains only schema data, payload size and structural signals, synthetic artifact size and digest, and target capability results. Raw artifacts are ephemeral. An unsupported, empty or failed live result cannot establish capture or analysis support. An unflagged browser or unsupported target may discover tools whose live result is empty.

The full R6 study still requires C01–C38 and matched browser-only, standard/extended, additional CDP and optional app-telemetry passes. Require fixture-specific ground truth, explicit coverage, recall and false attribution, bytes, timings, overhead, and visibility limits before evaluating the relative modes. The B0 audit result is local evidence.
