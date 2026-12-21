# Build for Bay Zero

Bay Zero runs independently installed programs that communicate through typed calls. This handbook is for people building those programs or connecting a separate client. You can build, install and test from a terminal.

**New here?** [Run your first call](getting-started/README.md) on a disposable Bay, then [write a small App](getting-started/first-app.md). You need Bun and a checkout of this repository. No existing account, production server or browser is required.

## Choose a starting point

| I want to… | Build | Start with |
| --- | --- | --- |
| Offer actions to a signed-in user | Installed App | [Workspace calls and the optional frame](components/apps.md) |
| Define an API other components can reuse | Service | [Publish a contract and call a Provider](components/services.md) |
| Supply a selectable implementation, delivery channel or login method | Provider | [Routing and specialized contracts](components/providers.md) |
| Connect a program running outside the Bay | External App | [Pair a client over WSS](components/external-apps.md) |

Here, “external App” describes a connection model. Third-party authors can build any of the four.

## Find a task

- [Getting started](getting-started/README.md) covers the test environment, the first build and a complete request.
- [Component types](components/README.md) explains who calls whom and where permissions apply.
- [Guides](guides/README.md) covers packaging, settings, data, files, background work, authentication, diagnostics and testing.
- [Reference](reference/README.md) lists manifest fields, SDK behavior, RPC names, grants, HTTP requests and errors.
- [Working examples](../../example/README.md) contains one implementation of each installed role. Pick an individual handler to study.

**Compatibility.** This is the development implementation of v0.6. Use the SDK, contracts and examples from the same checkout. The guides describe current behavior. A method such as `example.service.v1.echo` belongs to the example installation. A clean Bay does not supply it. The browser harness is temporary.
