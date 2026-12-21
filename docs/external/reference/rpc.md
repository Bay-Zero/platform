[Reference](README.md) / RPC

# Methods and permissions

Use the full method name as the outbound permission. Each row describes the SDK input and result, with `?` marking optional fields. Supply an empty object for a no-argument call. Installation approval must match the requested permission set. A dependency, inbound capability or frontend allowlist entry cannot replace an outbound grant.

## Built-in methods

| Method | Input | Result or behavior |
| --- | --- | --- |
| `bay.configuration.v1.read` | `{}` | `{values, missing}` |
| `bay.configuration.v1.changed` | Incoming change notice | Watch refresh permission, used with read |
| `bay.events.v1.publish` | `{topic, value}` | Live delivery to eligible subscribers |
| `bay.events.v1.subscribe` | `{topic}` | SDK installs a listener |
| `bay.events.v1.unsubscribe` | `{topic}` | SDK removes the subscription |
| `bay.storage.v1.migrate` | `{schema}` | null |
| `bay.storage.v1.query` | `{query, handle?}` | Array of rows |
| `bay.storage.v1.begin` | `{}` | Handle string |
| `bay.storage.v1.commit` | `{handle}` | null |
| `bay.storage.v1.rollback` | `{handle}` | null |
| `bay.files.v1.upload` | `{size}` | PUT ticket |
| `bay.files.v1.confirm` | `{id}` | `{id, size}` |
| `bay.files.v1.metadata` | `{id}` | `{id, size}` |
| `bay.files.v1.download` | `{id}` | GET ticket |
| `bay.files.v1.delete` | `{id}` | null |
| `bay.jobs.v1.enqueue` | `{method, args, at?, everyMs?, priority?, opportunistic?, timeoutMs?, retry?}` | `{id}` |
| `bay.jobs.v1.status` | `{id}` | JobStatus |
| `bay.jobs.v1.cancel` | `{id}` | JobStatus |
| `bay.notifications.v1.create` | `{message, recipient?, retry?}` | `{id}` |
| `bay.notifications.v1.list` | `{offset?}` | Array of notifications |
| `bay.notifications.v1.read` | `{id}` | Marks read and returns null |
| `bay.operations.v1.submit` | Telemetry | null |
| `bay.audit.v1.record` | `{action, outcome, scope?, target?, attributes?}` | `{id}` where ID may be null |
| `bay.audit.v1.query` | AuditFilter | `{records, after?}` |

## Additional grants and checks

| Task | Additional requirement |
| --- | --- |
| Consume a secret field | `secret.<field>` on the consuming installation |
| Publish or subscribe | `publish.<topic>` or `subscribe.<topic>` alongside the respective RPC permission |
| Schedule a job | Exact target method grant, target declared in `jobs` |
| Notify another user | `bay.notifications.v1.crossUser` is a permission only. External origins cannot use it |
| Call a Provider | Service with method permission and authorized selection |
| Call on behalf of a user | Required downstream grants throughout the live chain |

The SDK handles event delivery, registration and cancellation internally. Do not register private Core methods or call raw database, password or object Provider commands.

**Payload definitions** · [Configuration](../../../packages/contracts/configuration.ts) · [Events](../../../packages/contracts/events.ts) · [Storage](../../../packages/contracts/storage.ts) · [Files](../../../packages/contracts/files.ts) · [Jobs](../../../packages/contracts/jobs.ts) · [Notifications](../../../packages/contracts/notifications.ts) · [Operations and audit](../../../packages/contracts/operations.ts)
