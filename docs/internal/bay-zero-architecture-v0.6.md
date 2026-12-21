# Bay Zero architecture

**Specification v0.6 · Draft · 19 December 2026**

Bay Zero is a self-hosted, multi-user platform. A **Bay** is one running instance. A new Bay starts with zero installed Apps. Users can sign in, and administrators can configure the Bay and install components through the built-in web interface.

## Design philosophy

- **Self-hosting first:** A Bay must function without mandatory cloud accounts or hosted dependencies. Administrators may choose external Providers.
- **Resource efficiency:** Keep idle resource usage and communication overhead low. Avoid unnecessary processes, dependencies and infrastructure while preserving independent component lifecycles.
- **Modern, stable interfaces:** Use typed, backwards-compatible SDK contracts. Keep legacy protocols and external API details inside Providers so Apps remain independent of infrastructure changes.
- **Modularity and data ownership:** Centralize shared infrastructure and persistent platform data while allowing optional components and Providers to be replaced independently.
- **Pragmatism:** Reuse established standards and tooling. Prioritize a reliable backend before investing in frontend design or speculative capabilities.

Implementation details that remain open are collected in §7.

## 1. System structure

The **Core** runs the fundamental Services and manages the components attached to a Bay. All backend components use TypeScript and Bun. Bun is the default runtime, package manager, bundler and test runner. Linux is the production target. Linux and Windows support development.

| Component            | Responsibility                                                     | Where it runs                                                              |
| -------------------- | ------------------------------------------------------------------ | -------------------------------------------------------------------------- |
| App                  | Provides a user workflow and exposes the API for its frontend      | Independent backend process and browser UI                                 |
| Service              | Defines reusable operations and owns the rules for performing them | Inside the Core for fundamental Services, otherwise an independent process |
| Provider             | Implements one or more capabilities that Services can select       | Independent process                                                        |
| Runtime Manager      | Installs, configures, starts and monitors local components         | Inside the Core                                                            |
| Bootstrap Supervisor | Starts, monitors and replaces the Core                             | Independent host process                                                   |

```mermaid
flowchart TB
    Browser[Workspace and Admin UI] <--> Router
    subgraph Bay
        Supervisor[Bootstrap Supervisor] -->|supervises| Core
        subgraph Core
            Router[RPC router] <--> Services[Fundamental Services]
            Router <--> Manager[Runtime Manager]
        end
        Router <--> Apps[App backends]
        Router <--> Optional[Optional Services]
        Router <--> Providers[Providers]
    end
    subgraph External[User-managed host]
        Private[Private Services and Providers] <--> Remote[External App]
    end
    Remote <-->|WSS| Router
    Providers <--> Resources[Databases, file stores and external APIs]
```

File transfers follow §4.2.

### 1.1 Core Services

Core Services are built-in Core modules with typed contracts, lifecycle handlers, declared dependencies and any owned schemas. They share the Core's release, process and resource budget, and cannot be deactivated independently. Optional Services expose the same SDK interface, so callers never need implementation addresses or Provider credentials.

| Core Services | Defined in |
|---|---|
| Users, Authentication | §3.1–3.2 |
| Configuration | §3.4 |
| Storage | §4 |
| Events, Jobs, Notifications, Audit Log | §5.2–5.5 |

Internal Core modules manage platform infrastructure.

| Subsystem | Defined in |
|---|---|
| Component Registry | §1.4 |
| RPC Router, Connection Manager | §2.2–2.3 |
| Permissions | §3.3 |
| Runtime Manager | §6.2–6.3 |
| Observability, Update Manager, Backup Manager | §6.4–6.6 |

### 1.2 Provider hosting and selection

Providers run as independent managed processes on the Bay host, including those bundled with the platform. They may connect to external systems, which receive no Bay component identity. One Provider can implement several capabilities.

1. Administrators approve the Provider and its capabilities.
2. A Service selects the Provider using Configuration and authorized user context, passing only necessary inputs.
3. The Provider executes the operation. The Service applies domain rules and owns resulting changes to Bay data.

The Core tracks readiness per capability. Provider failure makes dependent operations unavailable. Switching Providers requires explicit configuration and must respect data ownership, privacy and billing.

### 1.3 Optional Services

Optional Services run in separate processes and register their contracts at startup. A Bay uses one active implementation per Service. Services may call other Services and select different Providers per capability.

### 1.4 Component Registry

The registry persists installation IDs, scopes, source revisions, contracts, dependencies, approved permissions and desired lifecycle state in Storage. Live connections, handlers and capability readiness are maintained in memory and reconstructed after restart.

Only approved capabilities can register. Disconnecting removes live registrations without deleting installation records. Dependency resolution checks contract compatibility and readiness, reports missing requirements and rejects startup cycles.

## 2. Interfaces and communication

### 2.1 Contracts

Components publish shared TypeScript contracts independently of implementations. The SDK provides typed calls and subscriptions. Authors type-check against current contracts before publication and maintain backwards compatibility.

Deployment executes the ordinary build and checks declared dependencies. It does not force components to rebuild against newer contracts.

### 2.2 RPC Router

All independent runtimes use JSON-RPC 2.0 over persistent WebSockets with JSON serialization. Embedded Service calls can dispatch in process under the same authorization rules.

1. The SDK sends an operation, arguments and request ID.
2. The router validates the envelope, resolves the handler in the registry and checks permissions (§3.3).
3. The handler executes with Core-generated caller, delegated user and correlation context.
4. The router verifies the responder and matches the result or error to the originating connection and request ID.

Bound message sizes, pending calls and queues. Return consistent errors for denial, invalid input, unavailable targets, timeouts and handler failures. A timeout does not establish whether an operation completed. Never automatically repeat a potentially non-idempotent operation with an uncertain outcome.

Validate inputs at frontend, external App, external API and configuration boundaries. Trusted local calls may rely on shared TypeScript types for payload shape. Envelope checks, permissions and Storage constraints remain mandatory.

### 2.3 Connection Manager

Manages admission, authenticated connection identity, heartbeats, liveness and per-connection quotas. Local runtimes use a private listener. Untrusted networks require WSS.

The SDK reconnects with bounded backoff and re-registers handlers and subscriptions. Pending calls do not carry over to new connections. Expired and revoked credentials cannot connect. Session revocation invalidates existing connections and subsequent dispatch.

### 2.4 Frontend boundary

The Workspace UI hosts built-in functionality and installed App frontends. Each App frontend calls its explicitly exposed backend API. The Admin UI uses the Core's administrative API.

Same-origin frontend code can act with the browser user's authority. Backend registration and frontend trust require separate decisions. The frontend loading design is deferred.

### 2.5 External Apps

Users may connect only external Apps, subject to instance policy. Services and Providers installed in the Bay require administrator approval.

- The registration belongs to one App and its authorizing user. Its type cannot change to Service or Provider.
- The App can invoke authorized operations and expose its API and Actions. It cannot register private dependencies as Bay capabilities.
- Private Services and Providers on the external host receive no independent Bay credentials, grants or subscriptions. The App is responsible for data it shares with them.
- Revocation invalidates registration credentials, grants and live connections. The App owner remains responsible for its host and runtime.

## 3. Identity and configuration

### 3.1 Users Service

Owns stable account IDs, profiles, roles and account status in a protected Storage namespace. Ownership and sharing grants reference the ID, which survives login-method changes.

The API supports account creation, lookup, permitted profile edits and administrative role/status changes. Initial roles are Admin and User. Admin authority does not grant private-data access. Host operators with direct database and key access remain outside this guarantee.

Administrators create accounts and configure public registration. Authentication checks this policy before provisioning an unknown identity. Disabling an account revokes its access through Authentication.

### 3.2 Authentication Service

Authentication owns Bay sessions, identity links, login-attempt state and device identity. Multiple verification Providers can operate concurrently, with each declaring its supported login methods and required configuration.

```mermaid
sequenceDiagram
    participant UI as Sign-in UI
    participant A as Core Authentication
    participant P as Verification Provider
    participant U as Core Users
    UI->>A: Start selected login method
    A->>P: Begin verification
    P-->>A: Challenge or redirect
    A-->>UI: Continue login
    UI->>A: Return proof or callback
    A->>P: Complete verification
    P-->>A: Verified identity or failure
    alt Verified and linked
        A->>U: Check local account status
        U-->>A: Account status
        A-->>UI: Issue session only for an active account
    else Verified but unlinked
        A-->>UI: Apply registration policy
    else Verification failed
        A-->>UI: Reject login
    end
```

- **Verification:** Bind attempts to the initiating client and selected method. A local password Provider checks credentials against password hashes in its protected namespace. External identity Providers verify upstream identity. Failed, expired or mismatched attempts cannot create sessions.
- **Identity links:** Map the identity authority and stable subject identifier uniquely to a Bay user. Multiple links per account are supported. Linking requires proof of control of both identities. Email matches alone cannot link accounts.
- **Sessions:** Only Authentication issues and revokes Bay sessions. Valid sessions can survive a verification Provider outage. Disabled accounts lose all sessions. Provider API access requires separate grants from login.
- **Devices:** After authentication, issue a credential bound to the user and device or session record. Users can register multiple devices and revoke them independently. Revocation invalidates associated sessions and informs Notifications. Device records can include a name, platform and last activity. Protect credential verifiers and exclude raw credentials from listings. Push tokens belong to Notifications (§5.4).

The SDK exposes login initiation and completion, identity linking and unlinking, session validation and revocation, and device registration and revocation. Verification Providers implement the challenge and verification contract.

### 3.3 Permissions

The Core stores permission definitions and grants separately from user roles. Local installations receive Runtime Manager credentials. External App credentials are issued for a specific registration.

Components declare required permissions. Administrators approve local grants. External App grants are bounded by instance policy and the authorizing user's rights.

Every call evaluates applicable component, user and resource grants. The Core propagates authenticated identity through delegated calls and jobs, never accepting a supplied user ID as proof of authority. Intermediate components cannot widen delegated permissions. Unknown or missing grants are denied. Storage enforces record scope separately.

Revocation takes effect on subsequent operations and background dispatch, including active connections. Completed effects cannot be undone. Grant changes are audited (§5.5).

### 3.4 Configuration Service

Components register schemas with field types, defaults, validation, conditional dependencies, secret flags and user-configurable settings. The Admin UI renders these schemas. Backend writes enforce the same conditions.

Effective configuration applies schema defaults, instance values and authorized user overrides in that order. Administrators decide whether users may override component-defined settings or choose approved Providers.

The SDK supports registration, retrieval, authorized updates and change subscriptions. Storage persists versioned component schemas, scope and overrides before changes are announced. Reconnecting runtimes retrieve current values. Missing required configuration blocks capability readiness. Writes fail explicitly if Storage is unavailable.

Secret fields are encrypted at rest and write-only in management interfaces. Only approved backend consumers can retrieve values. Secrets must never appear in frontend responses or telemetry. Bootstrap values are available before Storage initialization (§6.1).

## 4. Storage Service

Core Storage is the sole persistence API for platform and component data. Each Bay uses one logical database and an independently selected file store. Only the selected database Provider needs direct database credentials. Deployment directories are disposable.

### 4.1 Database Provider and structured data

Components declare typed tables in their namespaces during initialization. Repeated initialization preserves existing data. Versioned migrations preserve data unless destructive changes are explicitly authorized.

| Scope | Enforcement |
|---|---|
| User | Authorized user's records |
| Shared | Grant on the shared resource |
| Instance | Explicit instance-wide permission |

One table-centric typed query builder supports reads, writes, filtering, joins and transactions. It serializes a database-independent query tree. Storage validates table and column references, applies scope to every affected table and checks cross-namespace grants. The Provider translates authorized operations, including schema changes and transaction boundaries, into native database operations.

SQLite and PostgreSQL integrations ship from the first release. PostgreSQL may run locally or externally. Future Providers must implement the documented portable semantics for data types, constraints, indexes, queries and transactions. Unsupported operations and uncertain commit outcomes must be reported explicitly. Stateful Provider changes require migration (§6.6).

### 4.2 File Provider and transfers

Storage owns file IDs, location references, ownership, sizes, access rules and transfer state. File Providers store, stream and delete bytes using a shared contract supporting local and remote stores, including S3-compatible storage.

The SDK negotiates uploads and downloads over RPC. Storage checks authorization and quotas and issues time-limited, object-specific transfer credentials. HTTP(S) streams bytes through the Core or directly to the Provider, avoiding bulk RPC payloads. Untrusted networks require HTTPS.

```mermaid
sequenceDiagram
    participant SDK as Component SDK
    participant S as Core Storage
    participant P as File Provider
    SDK->>S: Request upload
    S->>S: Authorize and check quota
    S->>P: Prepare transfer
    P-->>S: Transfer details
    S-->>SDK: Scoped authorization
    SDK->>P: Stream bytes
    P-->>S: Confirm stored object
    S-->>SDK: Return file reference
```

Storage confirms completion before exposing files. The API also supports metadata and deletion. Reconcile abandoned uploads and incomplete deletions without exposing unauthorized objects.

## 5. Component interactions

### 5.1 Actions and routing

Apps, Services and Providers register typed Actions through the SDK. Authorized callers invoke them and receive results through the same RPC mechanism used by Service and Provider methods.

### 5.2 Events Service

The SDK supports typed event declaration, publication, subscription and unsubscription. The Core verifies publisher identity, namespace, grants and recipient scope. Subscriptions are connection-bound and held in memory.

Use bounded delivery queues so slow subscribers cannot stall unrelated components or exhaust memory. Events are temporary with no replay or delivery guarantee. Reconnecting clients fetch current state. Durable work belongs in Jobs.

### 5.3 Jobs Service

The SDK registers handlers and supports enqueueing, scheduling, cancellation and status retrieval. Jobs may run immediately, at a scheduled time, periodically or opportunistically when resources are available.

Persist the target, arguments, execution context, schedule, priority, retry and timeout policies before acknowledgment. Pending jobs survive Core restarts. At dispatch, check current authorization, target readiness and available capacity. Deactivated targets cannot execute jobs.

The scheduler prioritizes eligible work under concurrency limits. Opportunistic work considers host and target headroom. Handlers execute in their own runtime budget. Record outcomes and apply retry policy cautiously when execution may have produced side effects. Exact leasing, expiry and retry guarantees remain open.

### 5.4 Notifications Service

The SDK creates, lists and marks notifications as read, and registers delivery endpoints. Callers explicitly request meaningful notifications. Events do not automatically generate them.

Persist the recipient, message and delivery state before attempting delivery through configured Providers. Keep pending notifications across outages and retry according to policy. Track read status separately from channel delivery outcomes. Retries reference the existing notification.

Notifications owns each push token, channel, associated Provider, authenticated user/device and validity. Devices can replace their tokens. Revocation or invalid tokens disable delivery to that endpoint. Providers receive only necessary delivery inputs.

### 5.5 Audit Log Service

A shared SDK records and queries durable structured audit records in a protected Storage namespace. Components define namespaced action types and typed custom attributes. Configuration controls optional categories, captured attributes and retention per component or event type. Required Core security records cannot be suppressed by component settings.

| Field | Authority and meaning |
|---|---|
| Record ID, timestamp | Core-generated |
| Source, version, actor | Authenticated runtime and effective user/system context |
| Action | Namespaced operation |
| Target | Optional typed resource reference and scope |
| Outcome | Success, failure or denial |
| Request, correlation and parent operation IDs | Link cross-component calls and jobs |
| Severity, category, tags | Optional classification |
| Attributes | Component-defined typed details |

The SDK attaches trusted identity and correlation context automatically. Callers cannot override it. Core-generated records are distinguishable from component-reported claims.

The Core directly audits authentication outcomes, account/device changes, permission changes, administrative configuration, installation/deployment, restore and data deletion. Other components may report authorized application activity.

The API is append-only for ordinary callers. Authorized queries filter and paginate by time, component, actor, action, scope, outcome, resource and correlation. Retention and privileged deletion are explicit policies. Payloads and ingestion rates are bounded. Omit credentials, secrets and unnecessary private data.

Acknowledge durable writes only after persistence. Mandatory audit records must not disappear silently on Storage failure. Atomicity with side effects, export and tamper-evidence remain open. Direct database operators are outside the append-only API guarantee.

## 6. Deployment and operation

### 6.1 Installation and startup

A single Linux installer sets up host dependencies, a dedicated service account, directories, bootstrap configuration, initial Providers and automatic startup. Re-running preserves existing installation data. First-run configuration is completed in the web interface.

The platform monorepo contains the Core, built-in Apps and Services, SDK, UI, essential Providers, installer and Bootstrap Supervisor. Optional components use independent repositories.

Startup sequence:

1. Supervisor starts Core. Minimal `.env` and host-side deployment information locate and authenticate the database Provider without a DB-backed registry.
2. Start the selected database Provider and initialize Storage.
3. Load Configuration and expose bootstrap values. Values needed to reach or decrypt the database remain independently available.
4. Register fundamental Services, start their Providers and activate enabled optional components in dependency order.

### 6.2 Runtime Manager and component lifecycle

The Runtime Manager exposes administrative operations for installation, activation, deactivation, restart, uninstall, state and resource configuration.

1. Stage an administrator-selected Git revision or local source directory.
2. Read manifest metadata: identity, version, build/start commands, dependencies, capabilities, permissions and optional frontend entrypoint.
3. Approve code and permissions before executing dependency scripts or builds.
4. Resolve dependencies, prepare build, validate required configuration and start under resource limits.
5. The SDK invokes exported initialization (schemas and resources), startup (handlers and readiness) and shutdown (stop work and release resources) hooks in the target runtime.

| Desired state | Observed state | Behavior |
|---|---|---|
| Active | Starting | Wait for authenticated readiness |
| Active | Running | Monitor process, connection and health |
| Active | Failed/disconnected | Report affected dependencies, bounded restart policy |
| Deactivated | Stopping/stopped | Stop and suppress automatic restart |

Persist deployment state through the registry. Reconcile tracked processes after Core restart. Deactivation retains deployment and data. Uninstall removes deployment only. Data deletion is explicit.

External Apps have Bay-side connection monitoring and quotas. Their owners manage host processes, builds and restarts.

### 6.3 Resource limits and administration

Linux cgroups v2 enforce per-runtime CPU, memory, process and supported I/O/swap limits over complete process trees, including builds. Apply file descriptor limits and Storage quotas. The aggregate budget reserves capacity for the OS, Core, Supervisor and essential database infrastructure. Limits survive a Core restart. Embedded Services share Core limits.

Local processes require vetted code because same-privilege process separation is not a security sandbox.

All ordinary administration is available through the Admin Web UI and its API: installation, dependencies, state, resource limits, configuration, updates, backups, restore and diagnostics.

### 6.4 Observability

The SDK submits structured operational logs, metrics, health and trace context with authenticated source and correlation identifiers. Local resource metrics come from host controls. External runtime measurements are identified as component-reported.

Bound queues and volume through quotas, sampling and retention. Provide authorized query and live-stream interfaces. Exclude secrets and protect private data. Audit Log durability is governed separately.

### 6.5 Update Manager and recovery

The Update Manager coordinates release discovery, verification, staging, dependency checks, backup/migration readiness, activation and health checks. All platform components, including the Bootstrap Supervisor and bundled SDK and Provider releases, must be updateable through normal Admin Web UI administration without manual reinstallation. Build replacements separately from active deployments. Track exact revisions and require approval for new permissions.

| Target | Activation owner |
|---|---|
| Local App, optional Service or Provider | Runtime Manager |
| Core, built-in Services/Apps and UI | Bootstrap Supervisor |
| Bootstrap Supervisor | Independent host-level replacement mechanism |

Keep the known-good release until the candidate passes health checks. Rollback requires compatible code and database state. Restore data if a migration prevents code-only rollback.

The independent Bootstrap Supervisor starts and restarts the Core, activates platform updates and recovers failed releases. It requires no Core database, SDK or web UI. Minimal local scripts provide status, logs, restart, stop, safe mode and rollback. Safe mode suppresses optional component startup.

### 6.6 Backup Manager

Coordinates backups and restore through Storage and the active database/file Providers. Record included scopes, schema and release versions, and completion status. Providers expose snapshot and restore operations.

Maintain consistency between database records and file objects using coordinated snapshots or temporary write quiescence. Verify completion and retain protected bootstrap/recovery material. Restore requires administrative permission, compatible data and an audit record.

Provider migration preserves the authoritative source until the destination is validated and configuration is switched. Retain the recovery path until confirmation. Backup placement, encryption, retention and exact consistency strategy remain open.

### 6.7 Production layout

The following paths are relative to the installation root. They describe ownership and persistence. Exact host paths remain open.

| Path                             | Contents                                               |
| -------------------------------- | ------------------------------------------------------ |
| `.env`                           | Protected startup settings                             |
| `platform/`                      | Core, Supervisor and web releases                      |
| `deployments/apps/`              | Installed local App code                               |
| `deployments/services/`          | Installed optional Service code                        |
| `deployments/providers/`         | Installed Provider code                                |
| `data/`                          | Local database and files when selected                 |
| `staging/`, `tmp/`               | Replaceable build and transfer artifacts               |
| `logs/`, `backups/`, `recovery/` | Diagnostics, backups and independent recovery metadata |

### 6.8 Deferred capabilities

The initial architecture is backend-first. The following capabilities do not require new foundational Services now.

| Capability | Intended later direction |
|---|---|
| Global Search | Apps expose searchable resources through a future SDK interface. Indexing and querying can be implemented later. |
| Localization | Future frontend concern, potentially backed by a shared SDK and Service. |
| Automation | Future optional App or Service built on Events, Actions and Jobs. |
| Caching | No dedicated cache Service or cache infrastructure is planned. Add caching where implementation measurements or future frontend requirements justify it. |

## 7. Open implementation decisions

| Area                      | Remaining decisions                                                                                             |
| ------------------------- | --------------------------------------------------------------------------------------------------------------- |
| SDK and RPC               | Contract distribution, manifest format, lifecycle signatures, wire method names, cancellation and timeout rules |
| Identity and UI           | Credential rotation, account recovery, external App enrollment and frontend loading policy                            |
| Storage and configuration | Portable query grammar, transaction boundaries, migration tests, key rotation and bootstrap synchronization     |
| Background work           | Retry guarantees, duplicate handling, scheduling thresholds and deactivated Job targets                         |
| Host operations           | Resource defaults, supported distributions, release verification, Supervisor replacement and recovery tests     |
| Audit Log | Mandatory operation coverage, atomicity with side effects, retention policy, export, field schema and integrity options |
| Observability | Telemetry formats, storage and retention, sampling and correlation semantics |
