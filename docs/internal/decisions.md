# Technical decisions

[Plan](implementation-plan.md) · [Source draft](bay-zero-architecture-v0.6.md)

## Required by the brief and v0.6

- Use Bun and TypeScript in a backend-first monorepo. Minimize idle work and dependencies while preserving independent component lifecycles.
- Keep fundamental Services embedded. Run every Provider independently, including SQLite and password verification. Use persistent JSON-RPC 2.0 WebSockets between runtimes. Bootstrap the database Provider from protected host settings to break the registry startup dependency.
- Storage owns authorization and portable queries. SQLite and PostgreSQL must both ship in the first release. Admin status alone never authorizes private records.
- Start with zero Apps. Keep ordinary administration available through the built-in web interface and API by release.

## Confirmed by the user · M0

- D1 · Resolve all significant §7 decisions before any implementation. Test each milestone before advancing. The M4 sign-in checkpoint does not reduce release scope.
- D2 · Use Bun workspaces, independently versioned TypeScript contract packages, JSON manifests, exported initialize/start/shutdown hooks and major-versioned namespaced methods. This lets deployments check compatibility without rebuilding against new contracts. Local deadlines end waiting. Cancellation is best effort and uncertain operations are never retried implicitly.
- D3 · Support interactive transactions from the first Storage implementation. Bind handles to connections and impose strict deadlines so callers can branch on intermediate results without holding database resources indefinitely.
- D4 · Use a single-use host setup token for web onboarding, closed public registration by default, an independent local password Provider and revocable opaque session credentials. Persist only credential verifiers to limit exposure.

## Approved by the user · M0 continued

All numerical defaults are configurable starting points. Benchmark them during development and record workloads, results and any tuning in the plan.

### D5 · SDK and RPC details

- Use package semver ranges and methods such as bay.users.v1.lookup. Validate versioned JSON manifests before execution. Hooks receive a typed SDK context and abort signal and return Promise<void>. Initialize schemas, then start handlers, then signal readiness. On shutdown stop admission and drain bounded work.
- Use loopback WebSockets for managed processes. Pass a per-launch credential through a private pipe, invalidate it on process exit or replacement and authenticate each reconnect. Terminate public TLS at a trusted reverse proxy with an explicitly configured origin and proxy boundary.
- Start at 1 MiB per message, 64 outstanding calls and 4 MiB queued per peer with an aggregate 32 MiB queue cap. Reject overload and disconnect persistently slow peers. Default deadline 15 seconds, capped at 60 seconds. Propagate remaining time and use an explicit cancellation notification. Long work uses Jobs.

### D6 · Identity and UI

- Use HttpOnly, Secure, SameSite cookies for production browsers with origin checks. Expire sessions after 7 idle or 30 absolute days. Rotate at login and privilege changes, revoke on recovery or disablement. Rotate device and external credentials on renewal within 90 days. Invalidate previous credentials and affected connections immediately.
- Recover through another verified link or single-use offline recovery code. Allow host-only emergency Admin recovery with an audited, expiring setup flow. No email-only linking or administrator impersonation.
- Disable external enrollment by default. When enabled require signed-in approval of a single-use pairing code and explicit scopes. Defer rendering and isolation decisions until frontend development. Backend registration confers no frontend trust.

### D7 · Storage, configuration and transfers

- Start with booleans, safe integers, finite doubles, text, UTC millisecond timestamps, bytes and opaque JSON. Support nullability, primary/foreign keys, unique constraints and indexes. Use parameterized projections, comparisons, null tests, boolean combinations, inner/left equijoins, deterministic ordered pagination and single-table mutations. Apply scope before joins. Reject raw SQL and unsupported expressions.
- Serializable interactive transactions pin one Provider connection. Bind each handle to the originating connection, actor and delegation. Recheck grants per statement and before commit. Serialize statements within each transaction. Permit configurable concurrent transactions per component connection, bounded by Provider capabilities and available resources. Reject excess requests explicitly. Expire after 5 seconds idle or 15 seconds total. Roll back on loss before commit. Report conflicts and uncertain commits explicitly. No implicit retry.
- Test fresh initialization, upgrades from every supported schema fixture, interrupted migrations, rollback and data equivalence on both engines. Require explicit destructive authorization and a verified backup.
- Keep bootstrap connection settings and versioned encryption keys in protected host files. Expose a read-only redacted bootstrap view in Configuration. Avoid duplicate writable settings. Encrypt secret fields with authenticated encryption, write with the newest key and retain older keys through verified re-encryption and backup recovery windows.
- Prefer direct scoped transfers where supported, otherwise stream through Core. Reserve quota before upload, expire credentials after 10 minutes and reconcile actual size before publication.

### D8 · Background work

- Use a single Core scheduler with durable leases, 60-second expiry and renewal every 20 seconds. Persist an attempt ID and a stable job ID. After ambiguous execution mark the outcome unknown for inspection. Only explicitly idempotent handlers may opt into retries with a stable deduplication key, bounded exponential backoff and three total attempts. Apply the same rule to notification delivery.
- Pause deactivated targets, reauthorize on resume and coalesce missed periodic runs into one. Start with two concurrent jobs per Bay and one per target. Admit opportunistic work only below 70% CPU and memory usage at both host and target for 30 seconds. Missing measurements block opportunistic work.

### D9 · Host operations and recovery

- Initially support Debian, Raspberry Pi OS 64-bit and Ubuntu LTS on arm64/x64 where applicable with systemd and delegated cgroups v2. Use /opt/bay-zero as the configurable root. Keep Windows development adapters explicit about unenforced Linux limits.
- Reserve at least 40% of CPU and memory for the OS and essential processes. Cap optional runtimes initially at one CPU, 256 MiB, 64 tasks and 1024 descriptors each, builds at 512 MiB one at a time within the aggregate budget. Refuse starts that exceed capacity. Measure and tune before release.
- Verify signed platform release manifests against pinned keys and check artifact digests. Pin local component revisions and require explicit approval. Use a separate narrowly scoped systemd updater for Supervisor replacement. Keep two release slots and exercise power interruption, failed health checks, safe mode and incompatible schema recovery.
- Quiesce writes across both stores during snapshots. Default to encrypted local backups with an optional separate destination, seven daily and four weekly copies plus protected pre-upgrade snapshots until confirmation. Keep an offline recovery key separate from archives. Test full restore and migration before retiring the source. Local-only backups cannot survive host loss.

### D10 · Audit Log

- Require all §5.5 Core actions including failures and denials. Use its fixed fields and allowlisted typed attributes. Commit database mutations and mandatory audit records together. For external effects record durable intent first and reconcile missing outcomes on restart. Block unauditable sensitive changes, preserve emergency revocation and denial, and surface audit outages through protected host diagnostics.
- Retain mandatory records for 365 days and optional records for 30 days by default. Audit privileged retention changes, deletion and scoped JSON Lines exports. Use append-only API guarantees without cryptographic tamper evidence in the first release.

### D11 · Observability

- Use structured JSON logs, counters, gauges and histograms with W3C trace context. Core assigns trusted correlation and parent IDs across RPC and Jobs. Treat incoming external trace IDs as untrusted links.
- Use bounded memory for live streams and batch redacted summaries into Storage. Keep seven days or 100 MiB per Bay, evict oldest first. Sample 1% of successful traces and retain errors within quotas. Count dropped telemetry. Audit records follow D10 independently. No mandatory collector.

### D12 · Approved during M4 planning

For initial provisioning and password changes, the password Provider returns a newly generated verifier only to private Core provisioning. Core commits the verifier in the protected Provider namespace with the user, identity link and required audit record. This keeps provisioning atomic without delegating the transaction across runtimes. Only the Provider performs login verification. Exclude passwords and verifiers from responses and logs.

### D13 · Approved during M6

Keep SDK method names stable. Core resolves a Provider installation from authorized Configuration using the calling Service, method and trusted user context. Bind each dispatched call to that installation's live socket. Configuration changes affect subsequent calls. An unavailable selection fails explicitly, without fallback, to preserve data ownership, privacy and billing decisions. Service methods retain one active implementation. Bootstrap database access remains independent of database-backed configuration per §6.1.

### D14 · Approved during M6

Use a shared logical encoding for structured row charges, aggregated per installation and per user. Keep file-byte quotas separate. Monitor physical disk headroom independently because page layout, indexes and transaction logs differ by engine. Maintain counters atomically in the database Provider so concurrent writes, rollbacks and process loss cannot separate data from its charge.

### D15 · Approved for M7

Use Core-issued connection-bound call handles for nested authority. SDK handlers carry the handle automatically. Only the current responder may use a live handle. End authority with the parent call and recheck all applicable grants. Jobs require separate persisted context and fresh authorization at dispatch.

### D16 · Approved for M7

Intersect the instance allowlist, explicit grants to the authorizing user and the exact operations consented to at pairing. Both policy lists start empty. Admin roles never add delegated privileges. Recheck at admission and invalidate affected live access on revocation.

### D17 · Approved for M7

Require fresh proof through an existing linked method for each change. Bind the single-use attempt to the session, exact operation and target. Verify new identities independently through their Provider and preserve a usable login method. Never infer identity from email or login recency.

### D18 · Approved verification authority pinning

Pin the authority to the approved installation in persistent Configuration. Reinstallation, matching names and identical subjects never establish issuer continuity. Require proof of continuity and an audited migration before replacement. Keep the pin after uninstall to prevent another installation taking over existing links.

### D19 · Approved issuer migration proof

An Admin approves the exact authority and old and new installation IDs. Core challenges the currently pinned Provider through its authenticated runtime. Only a fresh affirmative attestation for this specific change can authorize it. Block replacement when the old runtime is unavailable. Commit the new pin and audit record together. Never repeat an uncertain commit.

### D20 · Approved for M8

The user owns uploaded files. Retain the originating installation ID for quota accounting across uninstall. Another App needs an explicit owner grant for the file. Derive both owner and installation from the authenticated call. Never accept them as upload parameters.

### D21 · Approved for M9

Signing out leaves scheduled jobs in place. Persist the user and originating installation as durable context. Check the current account, installation, grants and target readiness at dispatch. Allow explicit cancellation and revoke jobs when their authority is removed. Never persist session credentials or a transient call handle.

### D22 · Approved for M9

An uncertain result is retryable only if the approved target manifest declares that method idempotent and the caller explicitly requests retries. Recheck the declaration on every dispatch. Retain the job ID and deduplication key across attempts and issue a new attempt ID.

### D23 · Approved for M9

Require an explicit instance grant for notifications to another active user. Restrict external Apps to their own user even through indirect calls. Keep delivery state and read state independent.

### D24 · Approved for M10

An audit-query grant permits reading only the reporting installation's own claims. Delegated calls also require the acting user to match. A record targeting a component conveys no access. Reserve Core security records, instance-wide queries, exports and retention administration for Admin sessions. External Apps cannot use audit RPCs.

### D25 · Approved for M11

Use the recovery public key alone on the running Bay. Supply the offline private key only during restore. Never put it in a backup, normal host configuration or logs. Preserve protected bootstrap data inside the encrypted backup.

### D26 · Approved for M11

Pin distinct platform and Supervisor release verification keys at installation. Explicit approval is required to rotate either trust anchor. A platform signature cannot authorize Supervisor replacement.

### D27 · Approved for M11

On an empty host, require a one-time host-issued restore token in addition to the offline key. Restore into empty staging, verify compatibility and contents, record the operation and require separate explicit activation. Never replace the live Bay during restore.

### D28 · Approved for M11

Use one versioned logical snapshot through the Providers for backup, restore and cross-engine migration. Preserve schemas, scopes and quotas and verify the destination before switching.

### D29 · Approved for M11

Sign every encrypted archive with a dedicated Bay backup signing key. Authenticate its public key against a fingerprint kept with the offline recovery material. Verify archive provenance before decryption. Keep this key distinct from release verification and recovery encryption keys.

### D30 · Approved for M11

Invalidate restored sessions, devices and external credentials before activation. Hold queued jobs and notification delivery until an Admin reviews and explicitly resumes them. Preserve ambiguous in-flight outcomes for inspection. Recheck permissions and endpoint validity at dispatch.

### D31 · Approved for M12

Use sandboxed frames on one Bay origin with a narrow message bridge to the installed App's own exposed backend. Require separate frontend approval. Keep the opaque origin and omit same-origin access, browser storage and Admin credentials. Bind approval to the installation, revision and frontend content digest. Use self-contained HTML and explicitly declared frontend methods for this implementation.

### M12 implementation notes for D26 and D31

- The host operator rotates one pin at a time while services are stopped. Finish any pending update or rollback first. Require the new key to sign the exact active manifest. Persist both signatures before switching the pin atomically. Either side of the switch can verify the active binary using only its current pin. Installation reruns cannot change trust anchors.
- The Supervisor supplies the verified revision to Core for backup compatibility. Compiled restore runs built-in Providers using the same executable.
- Use an authenticated HTTPS iframe navigation and a dedicated MessageChannel per open App. The browser sends the HttpOnly cookie to Core for navigation. Opaque-origin App code receives only the port. Core validates the user, installation, approval digest and exposed method. The receiving SDK validates untrusted input. Revocation cancels pending calls on a best-effort basis. Uncertain effects are never retried.
- The browser harness is temporary by user request. A same-origin attachment endpoint streams owner downloads through Core because a browser cannot safely use a private loopback Provider URL. SDK transfer tickets remain available.
- Read a small installation registry in a single SQL statement. A full first page triggers a fresh transactional scan for consistent pagination. Look up individual installations by ID. This avoids exhausting interactive transaction capacity on concurrent Workspace reads.

### M12 recovery and capacity checks

- D9 uses systemd readiness notification. The Supervisor removes NOTIFY_SOCKET from Core's environment and announces readiness only after verified platform startup. A running Supervisor alone could previously pass the replacement check while Core failed to boot. Keep the systemd path request until the selected slot is healthy so an interrupted trial can fall back. Block overlapping update changes while that request exists.
- D28 uses the same encoded response budget for SQLite and PostgreSQL snapshots. Providers may return fewer rows than requested to respect the RPC limit. Core advances by the returned count and stops on an empty page. A row that cannot fit individually fails the snapshot. Never silently omit it.
- D27 empty-host restore continues to use a clean local file store. Recovery must work with the original database and bucket unavailable. The integration fixture stops both services before decryption and checks the owner download after activation.

### Example interface reference

Keep exactly one component of each role. Use independent handlers and a temporary generic frame so developers can copy an interface without adopting a domain model. Bundle shared TypeScript and the SDK before staging because the Runtime Manager copies only the selected directory. Keep host authentication helpers outside the installed App.

For §6.2, the SDK accepts an optional startup promise. Components using it can make authenticated outbound calls during initialization. Core sees their routes only after startup succeeds. This prevents activation and frontend approval from racing an App's schema migration. Failed initialization closes the connection. Reconnect restores existing subscriptions without replaying lifecycle hooks. Existing callers retain immediate registration.

### Documentation audiences

Keep [component developer documentation](../external/README.md) organized by onboarding, component role, task and interface. It describes the implemented checkout and uses terminal workflows so authors can test integrations before the UI is available. Keep platform design, milestone evidence and open engineering decisions under docs/internal. This split follows the repository owner's documentation structure and changes no runtime contracts.
