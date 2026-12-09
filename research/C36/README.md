# C36 scoped application diagnostics

Use the branch's lockfile and an owner-approved local Chrome installation. The self-contained runner serves an owned loopback fixture and invokes the built product CLI over MCP stdio. It uses a fresh browser profile and a private store under the selected output directory.

```powershell
npm.cmd ci
npm.cmd run build --workspace @yakkuza13/agentic-debugger
node research/C36/run.mjs 'C:/Program Files/Google/Chrome/Application/chrome.exe'
```

The expected result is `passed`. Unsafe and out-of-scope fixture tools stay out of the catalog, approved ordinary and debugging diagnostics return typed counters, the old references fail on same-document navigation and dynamic replacement, and an independent fixture log counts only the expected reads. Public results must omit the instruction canary and be at most 32 KiB. The runner writes its result inside a unique run folder and closes the session.

Windows scoped control contains the live MCP responses and the independent invocation counts. Windows metadata control contains the earlier discovery failure with zero invocations. To reproduce the metadata control, pass local run output after the Chrome path. That mode also gives owner approval to the JS fixture that declares `consequential` alongside `readOnlyHint`, so a browser that does not surface `consequential` fails at discovery before any invocation. The retained files came from the initial runner revision with the same fixture hash. The current runner additionally records its selected mode and observed maximum response bytes.
