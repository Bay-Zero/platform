# Bay Zero interface reference

One [App](App/main.ts), one [Service](Service/main.ts), one [Provider](Provider/main.ts). Each method demonstrates an interface with small inputs. You can try the methods independently. Only the calls that consume a previously created record need its ID.

## Run it

From the repository root with Bun installed, run the following commands.

```sh
bun install --frozen-lockfile
bun example/build.ts
BAY_SYSTEMD=1 bun test tests/examples.test.ts
```

The test builds and runs the trio on a fresh Bay in a Linux systemd user session. It removes its state on exit. Without BAY_SYSTEMD the process integration test is skipped. OpenSSL enables the separate WSS client test. The build bundles the SDK and shared code into each generated directory. The source directories contain TypeScript and the manifests point to the compiled main.js.

## Find an interface

| File | What to copy |
|---|---|
| [runtime.ts](runtime.ts) | Private stdin bootstrap, authenticated SDK connection, validators, lifecycle hooks, startup gate, cancellation and shutdown |
| [contracts.ts](contracts.ts) | Typed versioned calls and a validated event topic |
| [App/bay.json](App/bay.json) | App metadata, dependencies, grants, capabilities, frontend entry and method allowlist |
| [App/main.ts](App/main.ts) | Direct handlers, nested RPC, subscriptions, scheduling, notifications, audit and all six telemetry forms |
| [App/storage.ts](App/storage.ts) | Installation namespace, migration, user scope, typed CRUD, connection-bound transactions, commit and rollback |
| [App/files.ts](App/files.ts) | Ticket negotiation, byte upload, confirmation, metadata, bounded text download and deletion |
| [App/index.html](App/index.html) | Bare sandbox form and MessagePort calls. No session or Provider credentials |
| [App/client.ts](App/client.ts) | Separate trusted caller examples for password and verified login, identity linking and unlinking, device registration and renewal, notification endpoints, revocation and external WSS calls |
| [Service/bay.json](Service/bay.json) and [Service/main.ts](Service/main.ts) | Configuration watch, publication, typed Provider call, timeout and scheduler-only idempotent job handler |
| [Provider/bay.json](Provider/bay.json) and [Provider/main.ts](Provider/main.ts) | Multiple capabilities in one process, simulated delivery and explicit refusal of unsupported issuer continuity |
| [Provider/verification.ts](Provider/verification.ts) | Core-only challenge interface using a configured Ed25519 public key, signed purposes and key-derived subjects |
| [Integration test](../tests/examples.test.ts) | Exact setup requests, activation order, permissions, proof generation and assertions |

The installed App never imports the host-side client helper. Use externalEcho only with an enrolled external registration granted example.service.v1.echo and a trusted WSS /external endpoint. Never pass an Admin session to the frame. The database, raw object and password Provider protocols are reserved for bundled processes. See [SQLite](../packages/sqlite/index.ts), [PostgreSQL](../packages/postgres/index.ts), [objects](../packages/files/index.ts) and [passwords](../packages/password/index.ts) for those implementations.

## Install on a development Bay

Use the [Admin API](../docs/external/reference/http.md) with a fresh test Bay. Review the broad example permissions before installation. In a real component keep only the grants you use.

1. Stage each absolute directory under example/dist with POST /admin/stage and a directory field. POST /admin/install with the returned id and revision and the reviewed manifest permissions as grants. Keep the installation IDs separate from the names in bay.json.
2. Before activation, register each included schema.json via POST /admin/schema with id and schema. [Provider settings](Provider/schema.json) allow a public key. [Service settings](Service/schema.json) define an optional prefix. On small hosts use /admin/resources while stopped. The fixture reserves 0.25 CPU and 128 MiB per process.
3. Activate Provider. POST /admin/providers with service and provider installation IDs and method `example.provider.v1.echo`. Activate Service, then App. The App needs the downstream permission for delegated calls. Only the Service selects a Provider through Core.
4. Review the App HTML and POST /admin/frontend/review with its id. POST /admin/frontend/approve with id and the reviewed digest. Open example.app in Workspace.
5. For optional simulated delivery, bind service `core.notifications` to the same Provider for `notify.example.v1.deliver`. Register the test device as in App/client.ts. Only the literal example-device token simulates success. No message leaves the Bay.
6. For verification, set publicKey to an Ed25519 SPKI public PEM via /admin/settings and select authority examplekey via /admin/verification. Use a disposable key. The test signs the exact challenge locally. The Provider never receives the private key. Issuer migration requires independent continuity proof and is deliberately refused here.

## Try a call

Enter a full method such as `example.app.v1.echo` and JSON such as `{"text":"hello"}`. Every suffix below uses the same `example.app.v1.` prefix.

| Suffix | JSON input | Effect |
|---|---|---|
| echo, service, provider | `{"text":"hello"}` | Echo locally, via Service or via Service and configured Provider |
| events | `{}` | Count Service startup events seen since subscription. Restart Service to publish one |
| insert, select | `{"text":"hello"}`, `{}` | Insert a user-scoped row or read the first page |
| update, remove | `{"id":"…","text":"edited"}`, `{"id":"…"}` | Update transactionally or delete the specified row |
| upload | `{"text":"hello"}` | Save UTF-8 bytes and return metadata |
| metadata, download, deleteFile | `{"id":"…"}` | Inspect, read small text or delete an example file |
| enqueue | `{"text":"sample","retry":true}` | Schedule a side-effect-free job. Optional at is Unix milliseconds. Also accepts everyMs, priority, opportunistic and timeoutMs |
| status, cancel | `{"id":"…"}` | Inspect or cancel the returned job. Cancel periodic jobs when finished |
| notify, notifications, markRead | `{"text":"sample"}`, `{}`, `{"id":"…"}` | Notify the acting user, list messages or acknowledge one |
| audit, history | `{}` | Submit a policy-controlled report or query this installation's visible records |
| telemetry | `{}` | Submit sample log, counter, gauge, histogram, health and trace data |
| private | `{}` | Demonstrate a registered action excluded from the frontend allowlist. Expect denial |

Replace each ellipsis with the returned ID. Do not retry a timed-out write automatically. The job example opts into retries only when explicitly requested and declared idempotent in the approved Service manifest.

## Lifecycle and readiness

The shared runtime passes an optional startup promise to the SDK. When `client.initializing` is true the component can migrate tables, read configuration and subscribe to events. The SDK registers inbound methods after the lifecycle reports success. A failed initialization closes the connection without publishing routes. The Service startup event is ephemeral. The App counter starts at zero because Service normally starts first.
