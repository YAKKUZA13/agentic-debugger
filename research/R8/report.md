# R8 · Controlled multi-source correlation

The protocol froze eight fixture inputs and an independent list of expected relations and counterevidence. One arm presented normalized observations from each source separately. The other gave the same graph engine the same observations together. Both operated offline in Node 24.13.0 on Windows x64. No model or browser participated.

The outcome is scoped temporal correlation between known endpoints. The single-source arm lacks one endpoint for each declared cross-source relation by design. This control measures the value of combining evidence for those queries. It does not estimate a model's general diagnosis accuracy or time-to-fix.

| Measure | Single sources | Joined observations |
|---|---:|---:|
| Expected relations recovered | 0/7 | 7/7 |
| Unexpected temporal relations | 0 | 0 |
| Unsupported causal claims | 0 | 0 |

All 8 of 8 hashes repeated after reordering equivalent observations, coverage and clocks. The nested control contains three observed overlaps with a measured union of 30 ms. The disjoint/foreign-thread control retained scoped counterevidence. Missing clock mappings and clock uncertainty prevented correlation. The graph preserved independent network and CPU observations without an asserted dependency, and preserved similarly identified heap marks without joining retention across document scopes.

Fixture input bytes were 1,376–3,841 and local graph bodies were 2,492–7,586 bytes. The first graph query pages in the fixture loop were 1,043–5,622 bytes before the MCP envelope. The separate stdio first page was 2,961 bytes as a full client result. Logged offline wall timings are individual pilot executions on these small fixtures. Evidence compression and model context changes require their own test.

[Fixture data](fixtures.json), [ground truth](oracle.json), [runnable protocol](run.mjs) and machine results.

~~~powershell
npm.cmd ci
npm.cmd test
node research/R8/run.mjs research/R8/result-win-x64.json
~~~
