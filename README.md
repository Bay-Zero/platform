# Bay Zero

Building an App, Service, Provider or remote client? Start with the [developer documentation](docs/external/README.md).

Run with Bun 1.5.0 from the workspace root.

```sh
bun install --frozen-lockfile
bun run check
bun test
bun run dev
```

The development API listens on loopback port 3774. Set `BAY_PORT` to change it and `BAY_DATA` to select an isolated data directory (default `.bay`). A new directory receives an owner-only `setup-token` file. Treat it as a secret. The first successful setup removes it.

Use a local HTTP client. Send JSON POST bodies to the following endpoints. Keep credentials out of shell history. Browser origins are rejected by default. See the trust boundary notes below.

| Path | Input | Result |
|---|---|---|
| /setup | token, name, password | First Admin account |
| /begin | client (fresh random secret retained by the initiating client) | attempt |
| /complete | client, attempt, name, password | session |
| /users | name, password and Admin bearer session | New User |
| /disable | id and Admin bearer session | Disabled account |
| /revoke | Empty object and bearer session | Revoked session |

Use the session as an Authorization bearer token for GET /session. Names use lowercase letters, digits, dot, underscore and hyphen. The initial minimum password length is 12 characters. Public registration is closed.

Run `bun benchmarks/rpc.ts`, `bun benchmarks/storage.ts` and `bun benchmarks/password.ts` separately to measure local defaults.

## Integration checks

Set `BAY_SYSTEMD=1` for transient Linux user service tests and `BAY_PG_BIN` to a PostgreSQL server binary directory for the [portable Storage suite](docs/internal/storage.md). Both sets are optional in a basic development run. Use both for full coverage. The PostgreSQL fixture initializes its own temporary cluster. Run `bun benchmarks/host.ts` on a systemd host to measure process launch overhead.

Administrator sessions can POST to `/admin/stage` with a local directory or a Git URL and exact revision. Inspect the returned manifest before POSTing the staged id, revision and grants to `/admin/install`. Builds and activation run vetted code with host privileges of the service account. Use only trusted sources. POST the installation id to `/admin/activate`, `/admin/deactivate`, `/admin/restart` or `/admin/uninstall`. POST an empty object to `/admin/components` for current state.

POST `/admin/providers` with service and provider installation IDs, method and optional allowOverride. Authorized users can POST `/providers/override` for their own selection. Core resolves the target without changing SDK method names. See [Storage](docs/internal/storage.md) for quotas.

## Trust boundaries under development

Browser requests are disabled by default. Setting `BAY_ORIGIN` to an exact HTTPS origin enables origin-checked requests with Secure HttpOnly cookies behind a trusted loopback TLS terminator. The proxy must overwrite the forwarded protocol and restrict the private RPC upstream to the exact `/external` upgrade path. Do not expose the private listener or deploy this development server publicly.

POST `/external/policy` as Admin with grants to configure the instance allowlist, and separately with a user account ID and grants for that account. Both start empty. A signed-in user approves an App using `/external/approve` with its name, grants and optional actions. App names use the ext namespace. Exchange the single-use code at `/external/exchange`. POST the registration id to `/external/revoke` to revoke it. External input requires an explicit validator at the target handler.

POST `/devices/register` with a name to bind the active session. Use `/devices` to list, `/devices/renew` with id and token to rotate, or `/devices/revoke` with id to revoke the device and its session.

Use POST `/recovery/issue` with the signed-in session and current password to issue a single-use offline code. Store it separately. POST `/recovery/complete` with name, code and replacement password to consume it and revoke previous sessions.

## Identity changes

Use the SDK's `authentication(base)` client. List linked identities with `links()`. Pass the current identity, target identity and operation (`link` or `unlink`) to `beginChange`. Complete the same change with the returned attempt, fresh proof of the current identity and, for linking, separate proof for the target. A failed or expired attempt requires a new challenge. Verify an existing external login with `beginVerified` and `completeVerified`.

Verification Providers implement the [challenge contract](packages/contracts/verification.ts). Use the Admin POST endpoint `/admin/verification` with the authority and approved installation id. Both verification methods must be declared. Pins survive uninstall. The included test Provider is a fixture only.

For emergency recovery on an initialized development Bay, start the Core with `bun packages/core/dev.ts --recover-admin` using the existing data directory. Read the owner-only emergency-token file locally. POST its token, a new name and a password to `/recovery/emergency`. The token expires after ten minutes by default and creates a separate Admin account. Existing users retain their identities.

To migrate a pinned authority, activate both installations and POST `/admin/verification/migrate` with `authority`, `previous` and the replacement `id` as Admin. The current Provider must implement `verify.<authority>.v1.attestContinuity` and independently establish that both installations use the same issuer and subject namespace. Only then return the exact challenge fields plus `continuous: true`. Never simply echo challenges. Core rejects stale, mismatched and unavailable attestations and commits the pin and audit together. Do not uninstall the current Provider before this migration.

## Files

Development defaults to a separate local File Provider. The SDK's `FilesApi` negotiates `bay.files.v1.upload` with a known byte size. Use `transfer(ticket, body)` for the HTTP PUT. Call `bay.files.v1.confirm` with the returned ID after the PUT succeeds. The file stays hidden until Storage verifies its size. Use `bay.files.v1.download` followed by `transfer(ticket)` for a streaming response. Tickets expire after ten minutes by default and authorize a single request. Keep them out of logs. Failed transfers require a fresh negotiation.

Authenticated owners can POST to `/files/list` with an optional offset or to `/files/metadata`, `/files/download` and `/files/delete` with an id. POST to `/files/grant` or `/files/revoke` with id and installation to control read access for another App acting for that user. The originating App needs the respective RPC permissions. Its uninstall leaves ownership and accounting intact. Revocation invalidates unconsumed download tickets for that file. Already streamed bytes cannot be recalled.

To select an S3-compatible store before uploading, POST to `/admin/file-store` as Admin with kind set to `s3`, an HTTPS endpoint origin, bucket, region, accessKeyId and secretAccessKey. Restart Core after saving. Use kind `local` for local storage. Selection requires an empty catalog, including pending and deleting files. Keep the bucket private and configure lifecycle cleanup of abandoned multipart uploads. Configuration encrypts credentials and the host passes them to the child over stdin.

For remote clients, set BAY_OBJECT_ORIGIN to the HTTPS origin and reverse proxy only `/objects/` to loopback BAY_OBJECT_PORT (default 3775 when an origin is set). Preserve the method, Authorization and Content-Length and disable body buffering. Local-only development uses an ephemeral loopback port. The production proxy and remote object storage still need deployment testing.

## Background work

Expose a job handler with the SDK's `jobHandler` wrapper and list the method in the approved manifest's `capabilities` and `jobs` arrays. The wrapper validates arguments and accepts scheduler calls only. Grant producers the method and `bay.jobs.v1.enqueue`. The `JobsApi` also provides `status` and `cancel` for jobs owned by the same installation and effective user. An enqueue request specifies method and args, with optional at (UTC milliseconds), everyMs, priority, opportunistic, timeoutMs and retry. Higher priorities run first. Periodic work skips redundant missed intervals. Logout does not revoke a job.

For retries the producer must set retry to true and the approved target must list the method in `idempotent`. Deduplicate effects in the handler using key. The key stays stable across attempts of one occurrence. A new periodic occurrence has a new key. Cancellation of running work is best effort. Check unknown outcomes before repeating a side effect.

`NotificationsApi` provides create, list and read. Grant `bay.notifications.v1.crossUser` to each approved installation in a call chain for an active recipient other than the acting user. External Apps cannot send across users. For delivery, select a Provider using `/admin/providers` with service `core.notifications` and a method such as `notify.push.v1.deliver`. Use the authentication SDK's registerDevice and registerEndpoint from the same signed-in session. Register again to replace a token. Delivery receives only token, message and the deduplication key. Return delivered, invalid or failed. The invalid result disables the specific token revision. Retry is opt-in as for jobs.

## Audit and diagnostics

Use the SDK with `AuditApi` and the specific grants `bay.audit.v1.record` and `bay.audit.v1.query`. Actions use the authenticated component namespace. Core supplies source, version, actor, time, request and correlation identifiers. Component queries see only their own reports, restricted to the acting user on delegated calls. External Apps have no audit access. Keep secrets out of action names, resource IDs, labels and attributes.

Admin POST routes under `/admin/audit/` include query, export (one JSON Lines page), policy and delete. Use the last returned ID as after. Filter by source, actor, action, scope, outcome, target, correlation, from and to. Policies select source and action, enabled, retentionMs and a map of approved attribute names to scalar types. All custom attributes are omitted by default. Core records have separate mandatory retention. Deletion requires expiration and is itself audited.

`ObservabilityApi` accepts namespaced structured events through `bay.operations.v1.submit`. Admin POST routes under `/admin/operations/` provide stats, query and live (JSON Lines). Query returns a batch cursor. Telemetry may be dropped under load. Audit writes are acknowledged only after persistence.

## Recovery development

Set BAY_RECIPIENT to an age recovery public key and install age on PATH to enable backups. Keep the corresponding private identity offline. The backup manager uses an independent Ed25519 signing key. Save the public fingerprint from the Admin backup list with the offline identity before relying on an archive. Protect the original fingerprint independently of the archive. Backups cover logical database contents, ready file bytes and Configuration encryption keys. Component code must be redeployed separately.

POST to `/admin/backups/list` or `/admin/backups/create` as Admin. The default local directory is backups under BAY_DATA. BAY_BACKUPS and BAY_SECONDARY override the primary and optional second destination. Preserve the .age archive and .age.sig signature together. Seven daily and four weekly backups are retained locally by default. Manual and pre-upgrade backups are protected.

For an empty host, use `bun packages/core/recovery/cli.ts` with BAY_ROOT pointing to an isolated installation root and BAY_RELEASE matching the source. Run `issue` to create the owner-only one-time host credential. Run `stage ARCHIVE TRUSTED_FINGERPRINT` with the offline age identity on standard input. Supply the returned staging ID to `activate ID` only after review. The destination must have no data directory. This path restores to SQLite and local files and preserves the source. A restored host creates its own backup signer. Save the new fingerprint before its first backup.

Restored sessions, device credentials and external registrations are invalidated. Review work through `/admin/restore/list` with offset and `/admin/restore/resume` with an id. In-flight attempts stay unknown. Resumed work rechecks authority. A deleted endpoint cannot receive delivery.

The Supervisor verifies signed executable artifacts against separate Ed25519 platform and Supervisor public keys. Release envelopes contain the exact JSON manifest string and a base64 signature. The local discovery directory is staging/releases under BAY_ROOT. Name artifacts by SHA-256 and envelopes by the same name plus .json. The Admin updates routes are list, stage, activate, confirm and rollback under `/admin/updates/`. Staging checks the approved revision, permissions, schema and protected backup. Schema-incompatible updates are blocked. The independent updater handles Supervisor activation. The local recovery script supports status, logs, restart, stop, safe, normal and rollback.

## Linux installation and host operations

The Debian-family installer requires Bun on the installing user's PATH, a systemd user manager and cgroups v2. Run `scripts/install BUNDLE PLATFORM_PUBLIC_KEY SUPERVISOR_PUBLIC_KEY` as root on a dedicated host. Supply two independently trusted Ed25519 public keys in PEM format. The bundle contains compiled executables named `platform` and `supervisor` plus their signed envelopes `platform.json` and `supervisor.json`. See [the isolated installation test](tests/install.test.ts) for the exact manifest format. Keep private signing keys off the Bay.

The default root is `/opt/bay-zero`. The installer provisions the bay-zero account, user services and protected .env. Set BAY_ORIGIN for the HTTPS proxy. Deployments and staging live under BAY_ROOT. The Supervisor uses BAY_ROOT/data for BAY_DATA. To use PostgreSQL in development, provision an owner-only `postgres.url` containing the connection URL under BAY_DATA before first startup. Startup refuses an existing SQLite file alongside this setting. Changing this file does not migrate a database.

For a planned signing-key change, finish pending updates and confirm the active release first. Stop the update path, updater and Bay service in the service user's systemd session. As that user, run `$BAY_ROOT/recovery/supervisor rotate TARGET PUBLIC_KEY ENVELOPE` with BAY_ROOT exported. TARGET is platform or supervisor. Supply the independently approved replacement public key and a new signature over the exact existing active manifest. Restart the Bay service and update path after successful rotation. A future installer rerun must use the new key.

## Temporary Workspace harness

Declare a self-contained HTML file as `frontend` and an array of the App's own namespaced capabilities as `frontendMethods`. Register validators with the SDK for those methods. After installation, an Admin POSTs the installation id to `/admin/frontend/review`, inspects the asset and methods, and submits id and digest to `/admin/frontend/approve`. Revoke with id at `/admin/frontend/revoke`.

Authenticated users POST an empty object to `/workspace/list`. The harness opens the approved asset in a sandboxed iframe and sends `bay.workspace.v1` with a MessagePort. Verify the parent window and use the transferred port to send a numeric request id, method and input object. Core binds calls to the selected installation and signed-in user. Replies contain id plus result or error. See [the browser fixture](tests/browser.mjs) for an example. Owners can POST to `/files/attachment/FILE_ID` for a streamed download without exposing a transfer credential to the page.

## Component examples

See the [Example interface reference](example/README.md) for one installable App, Service and Provider, their shared contracts and a disposable integration test.
