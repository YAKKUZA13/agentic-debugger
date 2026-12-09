# AD-26 lifecycle checks

Run all cases serially on an exclusive browser measurement slot. These checks verify observation and identity; they make no timing or GPU-performance claim. Use a disposable store and an owned sandboxed Chrome with a verified Perfetto 59.1 binary.

```powershell
npm.cmd ci
npm.cmd test
node research/B0/run.mjs $ChromePath $PerfettoPath artifacts/AD-26/quick --lifecycle-only
node research/AD-26/run.mjs $ChromePath $PerfettoPath
```

The B0 replay verifies the public MCP static and 100 native camera-like hash controls. The lifecycle runner isolates the real-browser adapter and calls its normal launch/capture/page APIs. A readiness barrier around each transition separates the two snapshots. Trusted clicks with a controlled long task provide the observation oracle.

| Case | Expected scope and observations |
| --- | --- |
| `route` | 100 `replaceState` writes, `pushState`, direct hash, Back and Forward apply in browser. One document and clock with advancing navigation epoch and supported observation sources. |
| `reload`, `managed-reload` and `cross-document` | Distinct document identities, two browser clocks, and a controlled long task and interaction on each side. Old data retains its old identity. If only a checkpoint arrives, old scope is partial. If neither a checkpoint nor final drain arrives, old scope is unavailable. The managed step takes an additional checkpoint before navigating. Perfetto v1 receives no single mapping for two documents. |
| `iframe` | Same-origin frame followed by a separate loopback hostname. Main document and route identity remain stable. Known top-level work stays observed. This case does not claim subframe inspection or verify OOPIF process classification. |
| `worker` | Fixture Worker is created, returns a message and terminates. Main document observation continues in the same scope. |
| `bfcache` | Visit another full document and use Back. A native `pageshow.persisted` oracle distinguishes restore from a normal replacement. On a restore, check stable identity and explicit observer coverage gap. On a normal reload, record BFCache unavailable while still checking the returned identity. |
| `cancel` and `recovery` | Abort while the first half of the workload is waiting. The already observed scope remains available and the next same-session workload completes. |

An optional case list can follow the positional output directory, for example `node research/AD-26/run.mjs $ChromePath $PerfettoPath artifacts/AD-26/recheck reload cross-document`. Keep earlier failed attempts alongside any rerun. BFCache restoration is recorded as a coverage gap when Chrome advertises it. These cases do not guarantee a cache restore.
