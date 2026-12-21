[Guides](README.md) / Background work

# Choose how work travels

| Need | Use | What a successful request establishes |
| --- | --- | --- |
| An immediate answer | [RPC](../reference/sdk.md) | The handler returned a result |
| A signal to current listeners | Events | The publisher submitted an event |
| Work that can outlive a session | Jobs | The scheduler recorded the job |
| A message for a person | Notifications | An inbox entry was created |

## Events

Define a [Topic](../../../example/contracts.ts) with a versioned name and runtime value validator. In initialization use `const off = await sdk.subscribe(started, listener)`. Keep one listener per topic per SDK connection and await `off()` during shutdown. Subscribe outside action handlers. Publish with `await sdk.publish(started, "started")`.

For topic `example.service.v1.started`, the publisher needs `bay.events.v1.publish` and `publish.example.service.v1.started`. The topic must belong to its namespace. Subscribers need `bay.events.v1.subscribe`, `subscribe.example.service.v1.started` and the unsubscribe method for cleanup.

Delivery matches the user's scope, including the absence of a user. An instance subscription does not capture user events. Subscriptions are restored on reconnect. Missed events are lost. To see the example counter advance, restart the Service after the App subscribes.

## Jobs

The target App or Service lists the method in both `capabilities` and `jobs`. Wrap the handler with [jobHandler](../../../packages/sdk/jobs.ts) to check the scheduler caller and validate arguments. The initiating chain needs the enqueue permission and the target method grant.

```ts
const { id } = await sdk.call("bay.jobs.v1.enqueue", {
  method: "example.service.v1.job",
  args: { text: "sample" },
  at: Date.now() + 5000,
  retry: false,
});
const status = await sdk.call("bay.jobs.v1.status", { id });
```

`at` is UTC epoch milliseconds. Other [options](../../../packages/contracts/jobs.ts) include `everyMs`, `priority`, `timeoutMs` and `opportunistic`. Cancel periodic jobs explicitly with `bay.jobs.v1.cancel`. Cancellation cannot undo an effect already performed.

The scheduler retains the user and origin across logout and rechecks access at dispatch. Never put a session or live call handle in arguments. A job can pause for an inactive installation, lose authority, or be held after restore. An unknown result requires reconciliation.

To request retries, set `retry: true` **and** list the method in the target manifest's `idempotent` array. Use the supplied stable `key` to deduplicate the effect. Each attempt has its own `attempt` identifier. Store the key with a local mutation atomically or pass it to a downstream system that supports deduplication.

## Notifications

Call `bay.notifications.v1.create` with `{message}` to address the acting user. A different `recipient` requires an active account and `bay.notifications.v1.crossUser` throughout the authorized chain. External Apps remain restricted to their own user.

List messages with `bay.notifications.v1.list` and `{offset: 0}`. Each item carries read state and delivery job states. Mark one read with `bay.notifications.v1.read` and `{id}`. Inbox success is separate from delivery to a device.

For outbound delivery, configure a [channel Provider](../components/providers.md#deliver-notifications) and [register a device endpoint](identity.md). A retry request needs idempotent delivery support. Restored deliveries remain held for Admin review.
