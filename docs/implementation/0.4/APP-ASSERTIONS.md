# APP-ASSERTIONS · AD-42

The selected specification assigns APP-01–05 to this package. The working parent was (archived privately), with the requested (archived privately) base in its ancestry. The implementation reuses AD-19's scoped application read adapter ((archived privately)), BUILD-IDENTITY ((archived privately)) and METRIC-VERIFY ((archived privately)). The AD-36–38 research and CPU correlation paths required no changes.

## Contract

- A typed scenario can declare an `appMeasurement` assertion. Use an owner-approved `debug_app` descriptor to pin the exact origin, backend, name and input/output schema hashes, plus the expected pathname and measurement name. Set `outputSchemaHash` to `null` for a schema-less numeric or boolean counter. Values are finite numbers, booleans or SHA-256 digests declared by the output schema. Predicates support typed equality and absolute numeric tolerance. Each read is limited to 32 values, 8 KiB and a 1.8 s deadline. Missing or invalid observations are inconclusive. A valid mismatch fails the assertion. The private run manifest retains the selected value and its application-reported source and scope.
- For external parity, the owner supplies `--trust-parity-runner <authority>:<32-byte Ed25519 public key in hex>`. The registered contract pins the runner, method, criterion, arm, build IDs, scenario and predicate. The external runner computes `semanticHash(payload)` using the repository's sorted-key canonical JSON and signs the 32 digest bytes with Ed25519. Submit the signed `{payload, digest, signature}` via `debug_import_attestation` and use the returned ID in `debug_verify.attestationRefs`. The payload schema is available in MCP tool discovery. The server verifies the content address, digest, signature, scope and predicate. The runner is responsible for producing the value.
- Saved verification includes native status, external parity checks and overall acceptance. Any proven mandatory mismatch fails acceptance. Missing required parity leaves otherwise passing acceptance inconclusive. External evidence cannot substitute for a native check. Both integration paths are optional and require no instrumentation SDK.

## Acceptance and verification

| Criterion | Local result and remaining scope |
| --- | --- |
| APP-01 | Controlled adapter fixtures checked a numeric counter, a tolerance boundary, boolean equality and declared digest equality. No compatible approved Chrome binary was available for a live WebMCP run. |
| APP-02 | Adapter fixtures rejected wrong origin, route and schema, stale references, unsafe or unapproved tools, and oversized output. They exercised cancellation plus route and schema changes during a read. |
| APP-03 | Real offline MCP stdio rejected bad payload digest, invalid signature, wrong build and wrong scenario. The signed fixture round-tripped through the content-addressed store. |
| APP-04 | Stdio fixture runs showed inconclusive acceptance with absent parity and failure with a valid signed mismatch. The saved native verdict stayed separate. |
| APP-05 | map application DEM pixel and floor-plan application geometry parity remain open. No approved executable project or app-specific runner was available for either application. The local digest oracle is a deterministic fixture. |

Full regression with Node v24.23.0 and npm 11.21.3 passed (157 passed, 2 browser-dependent skips, 0 failures). The run used `TMPDIR="$PWD/node_modules/.app-assertions-tmp" npm test` because the default temporary path was read-only. The implementation loop corrected a CLI shebang placement error caught by the build and supplied the missing comparability metadata in the stdio fixture. A fresh server build and targeted application diagnostics, parity, criteria and build-identity run passed all 17 tests after the final edits. `git diff --check` passed. The app result size limit applies after the browser backend delivers its response. No observer effect or application performance was measured.
