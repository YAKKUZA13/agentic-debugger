# R6 / R9 live comparative pilot

One serial arm per profile on Chrome 158.0.8127.108, Windows x64, with one owned loopback frontend. All five jobs succeeded and both functional assertions passed in every arm. Every capture manifest is partial. The loopback server saw one positive HTTP 202 and zero HTTP 418 negative requests per arm.

| Profile | Wall time, ms | Stored artifact bytes | Trace artifact bytes | HTTP 202 query coverage | Named CPU control |
| --- | ---: | ---: | ---: | --- | --- |
| baseline | 1,060 | 2,481 | 0 | Partial, no row | Unavailable |
| standard | 1,667 | 76,815 | 60,016 | Partial, no row | Unavailable |
| extended | 1,596 | 66,608 | 59,581 | Partial, no row | Unavailable |
| cdp-full | 1,293 | 64,435 | 57,395 | Partial, no row | Unavailable |
| cpu | 1,050 | 14,624 | 0 | Partial, no row | Detected |

Each network source reported zero observed rows and one dropped row with the generic reason “Observation limit was reached.” The collector also accounts for requests still pending at its boundary as dropped. The result establishes a common network observability gap despite positive independent ground truth. The exact drop cause remains unverified. No mode produced a false HTTP 418 attribution in the returned rows. Its absence cannot establish complete network coverage.

Standard, extended and cdp-full had complete chrome-trace and perfetto-layout coverage on the fixture. The explicit direct trace capture and import states both completed. Extended and cdp-full also reported complete browser-loaf coverage. The cdp-cpu profile alone returned the named compute function, with 98 inclusive and 62 self samples, 178.759 ms inclusive sampled weight and 112.956 ms self sampled weight. None of the returned top-40 rows contained the unused control function. CPU attribution is scoped to the sampled renderer and the public query.

The planner found the saved baseline ineligible for the network hypothesis with REQUIRED_SOURCE_PARTIAL and suggested another baseline pass subject to preflight. The executed baseline and fixed cdp-full arms both lacked the controlled network observation. The planner correctly identified absent baseline CPU evidence and recommended a separate cpu pass subject to preflight. The independently scheduled cpu arm answered the named-function question, and cdp-full did not carry that source. This compares the two arms for that specific preregistered question. It provides no general rate or workload-independent overhead estimate.

Only one workload and one observation per arm were collected. Fixed run order, setup and finalization are included in wall time. The full R6 catalogue coverage and matched control program remain open.

- [Preregistered protocol and reproduction command](live-protocol.md)
- [Runner with embedded owned fixture](live-pilot.mjs)
- Native rows, source coverage, bytes and planner outputs
