[Developer home](../README.md) / Reference

# Interface reference

| Look up | Page | Source of truth |
| --- | --- | --- |
| Bundle metadata and version constraints | [Manifest](manifest.md) | [Parser](../../../packages/contracts/manifest.ts) |
| Lifecycle, connection, calls and helpers | [SDK](sdk.md) | [SDK exports](../../../packages/sdk/index.ts) |
| Built-in methods, payloads and special grants | [RPC and permissions](rpc.md) | [Contracts](../../../packages/contracts/index.ts) |
| Trusted client and installation requests | [HTTP](http.md) | [Integration fixture](../../../tests/examples.test.ts) |
| Failure codes and safe recovery | [Errors](errors.md) | [RPC definitions](../../../packages/contracts/rpc.ts) |

Use RPC inside a managed runtime or paired client. Use HTTP from a trusted host client for session and installation tasks. The optional sandboxed document uses only the [Workspace bridge](../components/apps.md). Operator-only host maintenance, release signing and disaster recovery are outside the component API.
