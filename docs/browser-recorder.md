# Agentic Debugger

Agentic Debugger records what happened during a browser operation so a developer or an AI agent can investigate it. Instrument a search, checkout step, screen load, editor action, or asset build. Read the same versioned snapshot in JavaScript, in your own UI, or through optional read-only WebMCP tools.

The SDK has no runtime dependencies. It runs in browser apps and Node-based tools. Nothing is collected on import. An app starts its own operations and chooses which browser observers and tool adapters to attach. Snapshots stay in memory until the app exports them.

## Install

Build the archive from a checkout and install it in your app. You can also give the `.tgz` to someone else.

```powershell
npm ci
npm pack
# In your application
npm install /path/to/agentic-browser-debugger-0.1.0.tgz
```

## Instrument one user action

Create one recorder in your app's development entry point. End spans where the corresponding work finishes. Keep span names stable across framework and route changes.

```ts
import { createDebugger, measurement, observeBrowser, registerWebMcp } from 'agentic-browser-debugger';

const debug = createDebugger({ app: 'storefront', revision: 'dev' });
const browser = observeBrowser(debug, { resources: true });
const tools = registerWebMcp(debug, { enabled: true }).catch(error => {
  console.warn('WebMCP registration failed', error);
  return undefined;
});

export async function searchCatalog(query: string, signal?: AbortSignal) {
  const search = debug.startOperation('catalog.search', { signal });
  const request = search.startSpan('network.request');
  try {
    const response = await fetch(`/api/items?q=${encodeURIComponent(query)}`, { signal });
    if (!response.ok) throw new Error('Catalog request failed');
    const items = await response.json();
    request.end();
    search.measure('results.count', measurement(items.length, 'count'));
    search.finish();
    return items;
  } catch (error) {
    request.end('failed');
    search.finish('failed');
    throw error;
  }
}

export function readDiagnostics() {
  return debug.snapshot({ operations: 8, signals: 32 });
}

export async function disconnectDiagnostics() {
  browser.dispose();
  (await tools)?.dispose();
}
```

For Vue or React, attach observers at the app or provider boundary and dispose them at teardown. Place spans around the actual boundaries you need to inspect, such as a request, data conversion, or the DOM update after a state change. A synchronous render span measures that work on the calling thread. Browser interaction and long-task entries are separate signals on the same timeline.

Use the direct API from your console or diagnostics panel. For browser agents on a supported page, the WebMCP adapter registers `debug_get_snapshot` and `debug_get_operation`. Registration is explicit, and the same recorder works when `registerWebMcp` returns `unavailable`. [Chrome WebMCP registration and discovery](https://developer.chrome.com/docs/modern-web-guidance/guides/webmcp/agentic-javascript-tools)

## What goes into a snapshot

- Application and revision, schema version, and a monotonic clock with an optional time origin.
- Active and recent operations with stable IDs, spans, outcome, and typed measurements. Cancellation ends an operation once and stops late writes. Open spans on a failed or completed operation are marked `interrupted`.
- Browser long tasks, interaction timings, and optional resource timing. Resource signals carry durations and eligible byte counts. The browser adapters leave out URLs, request bodies, DOM targets and error contents. Caller-defined labels should identify operations, such as `checkout.confirm`.
- Explicit `unavailable` and `not-applicable` measurements. Measured zero round-trips as a number. The `sources` map shows unavailable or stopped browser observers. An active Event Timing observer may report only events above its configured threshold. [PerformanceObserver thresholds and buffering](https://developer.mozilla.org/en-US/docs/Web/API/PerformanceObserver/observe)

The defaults retain 24 completed operations, allow up to 24 active operations, and retain 80 browser signals. Completed history evicts its oldest entry. Capacity limits for live work and signal history increment `dropped` when hit. Consumers get detached copies of reports. The SDK accepts custom numeric measurements through `measure` and time-stamped signals through `recordSignal`, which lets an application keep its domain schema at its own adapter boundary.

## Try it on a normal frontend

Run the demo from the source checkout.

```powershell
npm ci
npm run demo
```

Open `http://127.0.0.1:4173/?debug=1` for the catalog with a request trace. The slow-server scenario increases the network span. The busy-renderer scenario performs synchronous work and produces a long-task sample. Read `window.agenticDebugger.snapshot()` in the demo's console. Add `&webmcp=1` in a browser with native WebMCP to expose the same diagnostics to a client. A normal catalog visit also works without the diagnostics panel.

## Run the portability experiment

Run the tests from the source checkout.

```powershell
npm test
npm run verify:consumer
```

Use Node 24 for the repository tools and a Chrome installation for the browser checks. `AGENTIC_DEBUGGER_CHROME` sets a custom executable. The verification installs the archive in an empty consumer, type-checks it, serves the catalog using the installed package, compares UI/JS/WebMCP snapshots, and checks that cancellation preserves the latest UI result. It also imports synthetic operations through the installed [operation report adapter](../examples/operation-report.mjs). Set `AGENTIC_DEBUGGER_OPERATION_REPORTS` to check a local report file with the same format.

The archive appears under `artifacts/`. Measurements and screenshots from the test appear under local run output. [Research design and provenance](research.md)
