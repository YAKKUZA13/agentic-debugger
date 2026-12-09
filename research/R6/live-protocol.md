# R6 / R9 live comparative pilot protocol

Run one serial attempt each in the order baseline, standard, extended, cdp-full and cpu in one owned headless Chrome session. All arms use the same local HTML, viewport, three workload phases, scenario, 150 ms settle and no warmup. This five-arm pilot is exploratory. Cold start and fixed order limit wall-time comparisons. No WebGPU, heap capture, application diagnostic or hosted model is used.

The loopback server must see exactly one controlled HTTP 202 and zero HTTP 418 negative requests within each arm. The UI confirms the 202 response and a successful invocation of the named 180 ms compute function. The second named function is defined and never invoked. The positive and negative controls are evaluated for the public network and CPU queries within the capture modes where scope allows them. An unobserved positive with missing or partial source coverage represents an observability limitation. An unobserved positive with complete scoped coverage is a candidate missed detection. A negative-control hit is a candidate false attribution. The CPU check uses the top-40 function query and cannot prove an execution absence outside that scope.

Capture the public job state and wall time, stored artifact bytes by kind, trace/import status, normalized coverage with scope field names, and public query status with bounded control rows. Keep model/task inputs synthetic and raw traces private. Record all five arms, including skipped or timed-out rows. The runner requests cancellation at 7.8 s per attempt, stops initiating arms after 47 s and closes at a 57 s overall deadline.

For R9, issue the typed network and CPU planning queries over the saved baseline. The planner's expected network decision is to reuse sufficient saved evidence if eligible. Its expected CPU recommendation is a separate cpu pass if coverage is missing and the engine is available. The independently scheduled cpu arm tests that recommendation. Compare the baseline network result with the cdp-full result for the same specific HTTP control, and compare the cpu arm with cdp-full only for the named compute-finding requirement. Do not equate the arms as total diagnostic capabilities.

Build with npm ci and npm run build --workspace @yakkuza13/agentic-debugger. Execute with a supported local Chrome and pinned Perfetto Trace Processor.

~~~powershell
node research/R6/live-pilot.mjs <trusted-chrome-executable> <trusted-trace-processor-executable>
~~~
