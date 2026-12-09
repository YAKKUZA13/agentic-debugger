# ADR 002 — Own one sandboxed Chrome and use the pinned DevTools MCP

Status: accepted. Recorded 2026-12-07.

The server owns a temporary Chrome profile and child Chrome DevTools MCP. Puppeteer starts Chrome with its sandbox and an ephemeral loopback debugger endpoint. DevTools MCP attaches to that browser. The adapter checks its advertised tool schemas, records the observed schema hash and keeps MCP page IDs separate from CDP target IDs. One trace start/stop pair per run supplies the Chrome trace. Fixed isolated-world observers provide supplementary document observations and browser instrumentation controls.

The MCP TypeScript SDK v2.4.0 supports the main stdio handshake and works with Chrome DevTools MCP v1.14.0. The v2 hello probe exercised input schema rejection, structured output validation and framing. The pinned runtime uses Puppeteer Core 25.19.0, CSV Parse 7.0.3, Ajv 8.20.0, Trace Mapping 0.3.31 and Zod 4.6.7. The first spikes used Puppeteer Core 25.6.0 and CSV Parse 6.1.0. Registry audit flagged their Chromium BiDi Zod dependency and the CSV parser, which prompted the pin changes. The repeat audit on the final lock reported zero known findings at the time of the check.

Perfetto Trace Processor v59.1 uses per-platform pinned official binary provenance, size and digest. An owner-selected executable is version-checked. The trace adapter imports Chrome gzip and runs predetermined typed query templates under explicit time, byte and row limits. Missing trace or native processor coverage stays visible in the report.

Top-level browser navigation is restricted to the approved origin policy, with default isolated loopback browser targets. Child environment, upstream opt-out options and a workspace-local trace path are controlled by the server. Application subresources retain Chromium's network behavior. The gateway exposes typed actions and evidence queries to MCP clients.
