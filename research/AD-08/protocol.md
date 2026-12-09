# AD-08 local heavy WebGL trace reliability

Predeclared formal cohort: 10 sequential attempts on the same isolated, owned headless Chrome session, local-only B0 graphics input and `cdp-full`. A pilot invocation is recorded separately and has no acceptance weight. Freeze runtime source files, dependency lock, fixture, Chrome executable and Perfetto binary before the formal series. Retain all attempts. Schedule an exclusive local browser slot for the full series. Do not retry failed attempts within the cohort or substitute other workloads.

The B0 fixture uses 1920×1080 at DPR 1, 302 generated markers, a 15→45° camera analogue and six seconds of WebGL clear/readback. It includes known long tasks, a known HTTP request, one unrecorded warmup, and fixed functional assertions. App code does not use a diagnostic SDK. `history=no` scopes this fixture to C32 while C31 verifies native history updates separately. Record the observed renderer. If software rendering is used, state that scope explicitly. This local workload runs offline and does not stand in for the map application acceptance revision or native inputs.

Each attempt must complete both functional assertions, preserve an actual app-ready signal and 302 markers, have a valid byte-bounded, event-bounded, checksummed Chrome artifact, import via Perfetto 59.1 with a nonempty slice set, and report scoped nonempty complete renderer task evidence. The overall run must be completed and the capture mode visible through `debug_inspect`. A row without any of these proofs remains in the denominator and is ineligible. Acceptance requires 10/10 eligible rows. G02 remains open because the exact map application workload is unavailable, independent of the local result.

Report elapsed prepare, start, finalize, stream/drain/compression, JSON validation, atomic commit and stream close times. Record import validation, binary resolution, native import/query and parsed output separately. Record bytes and the diagnostic server's observed RSS peak within each capture, sampled every 100 ms. This evidence does not establish Chrome, GPU, DevTools or Perfetto peak memory. Report per-attempt values plus nearest-rank p50 and p95 without averaging unrelated phases or implying a population reliability estimate.

Run the C32 deterministic negative suite independently. It covers Chrome buffer overflow, malformed/truncated JSON, stream interruption, stage budget, byte and event bounds, insufficient free disk, competing leases, trace-finalize stall, disconnect, close stall and cancellation cleanup. Keep native import negatives from the existing Perfetto probe. If the owned session cannot confirm trace cleanup, the next legal capture uses a new isolated owned session. A complete stream with scoped import failure remains available for offline diagnosis according to the product store's private policy.

```bash
npm ci
npm test
node research/AD-08/run.mjs /path/to/owned/chrome /path/to/trusted/trace_processor_shell artifacts/AD-08
```

The runner writes a result file and a private store under the output root. Distribute the result JSON and source. Retain the raw trace and browser artifacts in the local private store only. Reproduction requires the tested HEAD and runtime file hash match. A tagged future revision that changes capture logic is a new series.
