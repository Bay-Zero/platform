[Guides](README.md) / Identity

# Authenticate a trusted client

Use the [authentication SDK](../../../packages/sdk/authentication.ts) in a trusted host client. Installed App handlers already receive delegated authority. An [external App](../components/external-apps.md) pairs with its own registration. Keep passwords and user sessions out of both App bundles and frames.

## Password login

Use an operator-provided HTTPS base URL or HTTP loopback during local development. Registration is closed. An Admin creates accounts. Use the exact registered name and a fresh random client value for each attempt.

```ts
import { authentication } from "@bay-zero/sdk";

const auth = authentication(base);
const client = crypto.randomUUID();
const { attempt } = await auth.begin(client);
await auth.complete(client, attempt, name, password);
const account = await auth.validate();
// Perform trusted client work here.
await auth.revoke();
```

Keep the same client instance throughout. For another linked method use `beginVerified(client, authority)`, pass its `current` challenge to the issuer's proof flow, then call `completeVerified(client, attempt, proof)`. See [working helpers](../../../example/App/client.ts).

## Add or remove a login

1. Read `auth.links()`. Choose an existing `current` identity. Both `current` and `target` are pairs of `authority` and `subject`.
2. Call `auth.beginChange({operation, current, target})` with `link` or `unlink`.
3. Reauthenticate using the returned current challenge. For a link, also obtain independent proof for the target challenge.
4. Call `auth.completeChange(change, attempt, proof, newProof)` with the identical change and session. Omit the new proof for unlinking. Refresh links to confirm.

Each change needs a fresh attempt. A failed or expired proof requires a new challenge. The final login method cannot be removed. The [verification Provider guide](../components/providers.md#verify-identities) explains issuer pinning.

## Manage a device

Call `auth.registerDevice(name)` once for a session. Store the returned ID and token securely. Renewal requires a signed-in owner and the current token. Replace it with the token from `auth.renewDevice(id, token)`. Use `auth.devices()` to list records.

For a configured channel, call `auth.registerEndpoint(channel, token)` from the device-bound session using the channel's own delivery token. Keep it separate from the Bay device token. Calling `auth.revokeDevice(id)` invalidates the associated session. A restore invalidates device credentials, sessions and external registrations.
