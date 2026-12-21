[Reference](README.md) / SDK

# Bun and TypeScript SDK

Use `@bay-zero/contracts` for types and method constants and `@bay-zero/sdk` for runtime helpers. In this checkout these are Bun workspace packages. Bundle dependencies with the entry point. The [example runtime](../../../example/runtime.ts) provides local conveniences named `serve`, `action` and `noArgs`. Import those from the example or adapt them in your project.

## Startup sequence

1. A managed process reads the private JSON bootstrap from stdin. It includes the connection URL, token and installation namespace. Never log stdin. A paired client instead supplies its enrolled WSS credentials.
2. Call `connect<Api>(url, token, actions, options, externalValidators)`. The generic maps **outgoing** method names to `Operation<Input, Output>`. The actions object maps incoming names to async handlers. Validators map the same incoming names to predicates.
3. For startup work supply `options.startup`, a promise resolving to a boolean. With this gate, wait for `client.initializing` before authenticated outbound initialization. Resolve true after startup succeeds. Resolve false on failure. Without a gate, registration begins on connection.
4. Use `client.ready` to check successful registration. Bound the wait and handle failure. `runLifecycle(hooks, context, ready)` calls initialize, start, reports readiness and waits for the context signal. Shutdown also runs after partial initialization.
5. On shutdown release subscriptions, watches, streams and local resources, then call `client.close()`. Make cleanup safe if initialization never finished.

## Calls and handlers

`await client.call(method, input, {signal, timeoutMs})` returns the typed result. Options are optional. Send JSON objects or arrays. Workspace input must be an object. TypeScript types disappear at runtime. Validate incoming values, length, shape and allowed fields and check any untrusted response before using it.

An `Action` receives `(input, ctx)` and returns a promise. A missing result becomes JSON null. Direct external and Workspace calls require an explicit predicate in the fifth argument to `connect`. Validate local calls inside the handler too.

| Context field | Meaning |
| --- | --- |
| `caller` | Authenticated immediate caller, useful for Core-only handlers |
| `correlation` | Current request identifier |
| `traceparent` | Optional tracing context |
| `signal` | AbortSignal for cancellation and deadline expiry |
| `deadline` | Local monotonic deadline. Compare with `performance.now()` |

Await nested calls inside the handler using the same client. The SDK propagates live authority through async context. Never serialize it, substitute identity from input or assume detached work retains permission.

## Connection behavior

The SDK reconnects with bounded backoff, re-registers handlers, restores eligible subscriptions and refreshes a watched configuration. It does not rerun startup hooks or replay outstanding requests. A disconnect can leave a side effect uncertain. See [errors](errors.md).

[Transport defaults](../../../packages/contracts/limits.ts) include a 15-second call timeout, 60-second maximum, 64 pending requests and 1 MiB messages. These are configurable starting points. Server limits apply independently. Send file bytes through [transfer](../guides/files.md).

## Helpers

- [table](../guides/storage.md) constructs typed CRUD queries.
- [publish and subscribe](../guides/background-work.md) work with validated topics.
- [watchConfiguration](../guides/configuration.md) delivers snapshots and returns a cleanup function.
- [jobHandler](../guides/background-work.md#jobs) checks scheduler identity and arguments.
- [authentication](../guides/identity.md) manages a trusted client's session.

For exact signatures see [transport](../../../packages/sdk/transport.ts) and [lifecycle](../../../packages/sdk/index.ts).
