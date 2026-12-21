[Developer home](../README.md) / Components

# Choose the boundary

Start with the smallest component that owns the behavior. An App can call built-in Storage directly. Introduce a Service when multiple callers need the same rules. Introduce a Provider when the implementation should be selectable separately.

| Role | Runs where | Entry point | Who selects it |
| --- | --- | --- | --- |
| [App](apps.md) | Managed process | Approved Workspace method | Signed-in user |
| [Service](services.md) | Managed process | Shared versioned method | Core routes the active Service for that method |
| [Provider](providers.md) | Separate managed process | Implementation of a capability | Core resolves an authorized binding |
| [External App](external-apps.md) | Your own device or server | Paired WSS connection | User approves a registration within instance policy |

## Trace authority through a call

In the [working example](../../../example/README.md), a user requests `example.app.v1.provider`. The App calls `example.service.v1.provider`. The Service calls `example.provider.v1.echo`. The Provider sees its immediate caller. Core retains the originating App and acting user.

1. The App exposes the first method in its approved frontend list.
2. The App needs permission for both downstream methods. The Service needs permission for the Provider method. Each component declares its own inbound capabilities.
3. An Admin binds the Service and Provider installations for that method. If the selection is offline, the request fails.
4. The SDK carries the live parent call automatically. The delegated authority expires when that call finishes. Use [Jobs](../guides/background-work.md) for later work.

A manifest name, an installation UUID, a user account ID and an identity subject serve different purposes. Keep them separate. Never authorize from a user ID, role or Provider ID supplied as ordinary input.
