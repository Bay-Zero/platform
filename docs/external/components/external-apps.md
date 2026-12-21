[Components](README.md) / External Apps

# Pair a remote client

Use this route for software running outside the managed host. You need a trusted HTTPS API, the operator's WSS endpoint at exactly `/external`, and an installed Service with an external input validator. Never expose the private runtime listener. The local development server alone does not provide public TLS.

## Pair once

For this example the [Service](../../../example/Service/main.ts) must be active. Each row is a JSON POST. Replace the account ID with the intended user's ID. Policy writes set a complete list, so preserve existing intended grants on a shared Bay.

| Who | Path | Body |
| --- | --- | --- |
| Admin | `/external/policy` | `{"grants":["example.service.v1.echo"]}` |
| Admin | `/external/policy` | `{"user":"<account ID>","grants":["example.service.v1.echo"]}` |
| Signed-in user | `/external/approve` | `{"name":"ext.reader","grants":["example.service.v1.echo"],"actions":[]}` |
| Client receiving the single-use code | `/external/exchange` | `{"code":"<private code>"}` |

Both policies start empty. The user can approve only their intersection. Approval returns `{code}`. Transfer it privately and exchange it promptly. Exchange returns `{id, token}`. Store the registration ID for revocation and the token in protected device storage. A failed exchange can consume the code.

## Make a call

Use [externalEcho](../../../example/App/client.ts) from a trusted Bun process. Pass the operator's `wss://…/external` URL, the registration token and a test string. The helper connects, waits for readiness, calls the Service and closes. Never put the token in a URL. For a persistent connection use [connect](../reference/sdk.md) and close it during shutdown.

`grants` covers outgoing methods. Optional `actions` lists methods this client offers under its own name, for example `ext.reader.v1.ping`. Register matching handlers with the SDK. Neither list confers Admin authority.

## Remove access

The owning user posts `{id}` to `/external/revoke`. Policy changes also invalidate connections. Recheck approval after expiry or a restore. External clients cannot request raw Storage, Configuration, Audit, authentication, user management, runtime or internal Provider APIs. Use a narrowly scoped Service for application data. Cross-user notification delivery is excluded.
