[Components](README.md) / Providers

# Implement a selectable capability

A Provider runs in its own process. Two installations may offer exactly the same method. Publish the method in `capabilities`, implement the shared input and result types, and request only the outbound grants you need.

## Bind a Service to an implementation

For [the sample](../../../example/Provider/main.ts), install both bundles and activate the Provider. An Admin then posts this body to `/admin/providers` before activating the dependent Service.

```json
{
  "service": "<service installation UUID>",
  "method": "example.provider.v1.echo",
  "provider": "<provider installation UUID>",
  "allowOverride": true
}
```

Use the UUIDs returned by staging. The Service must have the method grant and the Provider must advertise it. If overrides are enabled, a user can send the same three string fields to `/providers/override`, omitting `allowOverride`. This changes their selection only. Test with two users and stop the selected Provider to verify that calls fail without switching implementations.

## Deliver notifications

Implement `notify.<channel>.v1.deliver`. Use a lowercase channel beginning with a letter, followed by lowercase letters, digits or underscores. Bind the method as above with `service` set to `core.notifications`. Verify `ctx.caller === "core.notifications"` and validate the [delivery input](../../../packages/contracts/notifications.ts).

- Treat `token` as confidential. Send `message` only to that endpoint.
- Reuse `key` to deduplicate attempts. Declare idempotence only if the downstream operation really supports it.
- Return `"delivered"`, `"invalid"` for an invalid endpoint, or `"failed"` for a failed delivery. The example simulates success for a test token and sends nothing.

## Verify identities

Implement the [verification contract](../../../packages/contracts/verification.ts) and restrict these actions to `core.authentication`. Select the active installation with `/admin/verification` using `{id, authority}`.

| Method under `verify.<authority>.v1.` | Input | Result |
| --- | --- | --- |
| `begin` | `{nonce, purpose}` | Challenge string for the client |
| `complete` | Same nonce and purpose plus `proof` | Verified `{authority, subject}` or null |
| `attestContinuity` | `{authority, previous, replacement, nonce, expires}` | Exact challenge plus `continuous: true` only with independent proof |

Bind verification to the exact nonce and purpose (`login`, `reauthenticate` or `link`). Use a stable issuer subject. See the [single-key demonstration](../../../example/Provider/verification.ts) and [trusted client](../../../example/App/client.ts). Keep private keys on the proving side.

Linked accounts pin the issuer installation. Migration requires Admin approval and an expiring single-use challenge attested by the currently pinned live Provider. Refuse when continuity cannot be proven. Matching subject strings alone establish nothing.

The bundled password, raw object and database protocols are private. For ordinary data access use [Storage](../guides/storage.md) and [Files](../guides/files.md).
