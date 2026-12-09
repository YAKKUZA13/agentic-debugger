# BUILD-IDENTITY · AD-47

Implemented against (archived privately) (CONTRACTS), above D0-INTAKE and base (archived privately). The latter already provides byte-based script and source-map checks for static CPU correlation. AD-47 adds deployment and run provenance to those checks and extends the existing immutable criteria ledger.

## Build attestation and compatibility

- An operator can authorize an exact serving origin with `--trust-build-origin <origin>`. The existing browser origin policy also applies. Supply `debug_connect.build` with `revision`, `assetManifestSha256`, and `worktreeSha256` for a dirty tree. Compute the asset manifest digest from the approved immutable artifact manifest. The golden fixture uses a canonical JSON object from served paths to SHA-256 digests of the exact asset bytes. The build ID is `build-` plus SHA-256 of the UTF-8 canonical JSON array `["owner-http-build-v1", origin, descriptor]`, with object keys sorted and no added whitespace.
- Configure the approved deployment to send `X-Agentic-Build-Id` with that ID on the main document and executable responses. A pinned static server can set the header without any page SDK. The operator is responsible for making the header describe the deployed bytes and serving an immutable deployment for the session. The debugger observes the browser responses and checks the same pin at both measurement boundaries. Git and manifest digests remain operator-provided. Browser checks use response metadata.
- Pinned capture uses a fresh owned browser at connect, cold reset before measurement, service-worker bypass, and a single main frame. Foreign, cached, service-worker, incomplete, or mismatching executable responses invalidate the binding. Observable WebSocket and EventSource activity, worker or frame attachment, and measured document navigation are refused. To switch revisions, close and connect with the new descriptor, then run the normal reset and any campaign preflight. Existing label-only flows remain available with declared provenance.
- Freeze `debug_criteria.plan.armBuildIds` with both IDs before capture. The run store commits the pin with the run, scenario, and reserved criteria/arm, then commits the boundary observations and artifact digests at finalization. Missing proof or an interrupted run cannot become verified. A new registered verdict checks both pinned arms. Historical v1 runs and stored verdicts retain their original evidence and semantics. Registered verification requested now needs committed build proof to pass.
- For a pinned run, direct source-map inspection requires the optional `sourceMapSha256` for that map. Static correlation requires the optional `staticIndexSha256` equal to the loaded index's semantic `indexHash`, plus the existing per-script and per-map checks. This scope covers the observed main renderer. This leaves unobserved worker and iframe code, silent deployment changes, and HMR outside the monitored channels outside the attestation scope. Use an immutable static deployment for formal runs.

## Acceptance

| Criterion | Result | Evidence |
| --- | --- | --- |
| BUILD-01 | Verified with local goldens | Same revision with different dirty-tree digest, asset bytes, or path mapping yields different IDs. Identical approved inputs produce the checked-in golden ID across key order changes. |
| BUILD-02 | Fixture coverage, live open | Simulated browser events exercise a fresh cold context per revision and in-place revision refusal, cached and service-worker responses, mid-run asset change, and WebSocket invalidation. Chrome was unavailable for the live context and rebind controls. |
| BUILD-03 | Verified with local controls | Wrong arm/pin and missing fingerprint fail before attempt reservation. Stale criteria, changed assets, a wrong static DB digest, and a changed source map cannot provide verified build evidence. An invalid arm retains an inconclusive revision check. |
| BUILD-04 | Verified with local store and stdio | Reopened manifests preserve the committed ID and reject a changed manifest. Recovery keeps an interrupted run unverified. A registered synthetic two-arm network comparison uses the committed identities through stdio and reads back the sealed verdict. Historical label-only manifests remain readable. Fixture values are deterministic inputs. |
| BUILD-05 | Open | Neither the approved Qwen/floor-plan application build pair nor a provisioned Chrome binary was available. No live CPU measurements or statistical verdict were produced. |

## Verification

- `npm test` built both packages and exited 0 with 95 passed and one skipped opt-in Chrome test.
- `node packages/server/dist/cli.mjs doctor --offline` reported missing Chrome and Perfetto 59.1, with DevTools MCP 1.14.0 available.
- `git diff --check` passed. Changes are unstaged.
