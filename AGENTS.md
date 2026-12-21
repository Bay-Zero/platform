# Bay Zero

Read [v0.6](docs/internal/bay-zero-architecture-v0.6.md), the [plan](docs/internal/implementation-plan.md) and [decision log](docs/internal/decisions.md) before changing code. Preserve the source draft. M0 approved. Follow D31 for App isolation and keep rendering temporary. Keep numerical defaults configurable and benchmark them. Raise any newly discovered significant choices before affected work. Record approved changes and rationale. Never treat a proposal as approval.

- Use Bun and strict TypeScript for backend code. Target Linux production and Linux/Windows development. Keep host-specific behavior behind explicit interfaces.
- Work in milestone order. Run focused tests, the accumulated Bun suite and type checks before advancing. Record commands, outcomes, skipped checks and remaining gaps in the plan. Update these instructions as workflows change.
- Keep contracts independent of implementations. Use separate processes for all Providers. Route persistent data through Storage, with only the selected database Provider accessing the database. Respect the bootstrap exceptions in §6.1.
- Derive authority from authenticated context. Deny missing grants, check every affected table and invalidate revoked access. Never log secrets or retry uncertain side effects automatically.
- Bound queues, timeouts and resource use. Prefer small modules and measured changes. Keep optional infrastructure out of the default install.
- Use isolated temporary state for tests. Never target a real Bay for destructive or recovery tests.
- No image generation on this machine, including tools, APIs, scripts or delegation. Use actual UI code, existing assets and screenshots. Include this prohibition in any delegated brief.
- Run `bun install --frozen-lockfile`, `bun run check` and `bun test` from the root. Format TypeScript with `bun x prettier --write` on changed files.
- Use `bun run dev` for the local development API. For smoke tests set BAY_DATA to a fresh temporary directory and BAY_PORT to 0. Keep credentials out of output.
- To include the PostgreSQL suite set BAY_PG_BIN to the directory containing initdb and pg_ctl. On this host use $HOME/.cache/bay-zero/pg/usr/lib/postgresql/17/bin. The fixture manages a disposable cluster.
- Set BAY_SYSTEMD=1 to run Linux systemd integration tests in a delegated user session. These start disposable units. Run both integration flags together before advancing M6.
- D13 keeps Provider selection in Core. Never take a target or delegated identity from RPC arguments, or substitute another installation during an outage.
- Keep SDK delegation tied to the receiving socket and live parent call. Never persist an RPC handle as job authority. External grants must satisfy D16.
- The WSS integration fixture uses OpenSSL to create an ephemeral test certificate. Check for skipped tests when it is unavailable.
- D17 requires fresh single-use proof bound to the session, operation and target for every identity change. Verify the new identity independently and guard the final method in the same transaction.
- D18–D19 require the live pinned verification Provider to attest any replacement. Keep the challenge single-use and commit the pin with its audit record.
- D20 keeps files user-owned across uninstall. Charge the originating installation and require explicit owner grants for other Apps.
- Include the isolated S3 compatibility tests with BAY_S3_BIN=$HOME/.cache/bay-zero/s3fixture/node_modules/.bin/s3rver on this host. Run with both existing integration flags. The executable is a test-only dependency. Never give these fixtures production credentials or bucket names.
- Keep file transfer secrets out of URLs. Bind the App to the authenticated root call, keep grants owner-controlled, and reject store changes while file records exist until verified migration is available.
- D21 allows jobs to survive logout. Reauthorize durable user and origin at dispatch. Never infer authority from a job payload.
- D22 requires explicit caller opt-in and target idempotence for retries. D23 denies external cross-user notifications even through delegated calls.
- D24 restricts component audit reads to their own reports and effective user. Never grant access based on a record target. Exclude external Apps and keep Core records Admin-only.
- D25–D26 keep the recovery private key offline except during restore. Pin distinct platform and Supervisor verification keys. Never infer approval for rotation from a release manifest.
- D27–D28 require one-time host authority, empty staging, validation and explicit activation. Test logical snapshot interchange in both directions.
- D29 requires signed encrypted archives. Verify the backup signing public key against the offline fingerprint before decrypting.
- D30 clears restored credentials and holds queued work before activation. Never replay a restored in-flight operation.
- Resolve routine implementation choices independently and document rationale. Ask only when a consequential tradeoff genuinely needs the user’s judgment.
- Set BAY_AGE_BIN=$HOME/.cache/bay-zero/age/usr/bin alongside the three integration flags for encrypted recovery tests. Run `sh tests/compiled.sh` to build and smoke-test standalone processes in disposable state. Never run live service recovery scripts during tests.
- D31 requires separately approved opaque-origin App frames. Never add allow-same-origin or relay arbitrary URLs, RPC targets, cookies or session credentials.
- Current delivery is backend-only with a bare temporary browser harness. Avoid frontend polish and permanent UI work.
- Run the disposable HTTPS browser fixture with `BAY_SYSTEMD=1 BAY_PLAYWRIGHT=$HOME/.cache/bay-zero/browser/node_modules/playwright-core node tests/browser.mjs` on this host. It uses Chromium, OpenSSL and a test App. Without BAY_SYSTEMD the App tests are skipped.
- Keep installed deployments and staging under BAY_ROOT. Keep database settings, local objects and host Configuration keys under BAY_DATA. Use temporary paths for both in tests.
- Run `bun benchmarks/workspace.ts` on Linux to measure authenticated Workspace reads and process-tree PSS. Preserve the concurrent registry read regression test.
- Test signing-key rotation only with disposable keys and an isolated layout. Never rotate real trust anchors as part of testing.
- With BAY_SYSTEMD=1 the installation test links uniquely named temporary service and path units under the user runtime directory. Keep the updater command and BAY_UNIT for the recovery script scoped to that same generated service. Stop and unlink only the test units. Never test against bay-zero.service.
- Set BAY_LOAD_SECONDS to a positive integer for sustained eight-reader batches in `bun benchmarks/workspace.ts`. Keep this workload separate from latency-sensitive tests for comparable measurements.
- For database snapshot changes, run the migration test with PostgreSQL and the archive test with PostgreSQL, S3 and age. Preserve byte-limited paging and the offline source recovery case.

- Keep example as one App, one Service and one Provider with independent interface samples. Run `bun example/build.ts` and `BAY_SYSTEMD=1 bun test tests/examples.test.ts`. Generated example/dist bundles stay untracked.
- Keep platform engineering notes in docs/internal and third-party developer guides in docs/external. Update the relevant folder index and check public examples against contracts and integration tests when interfaces change.
