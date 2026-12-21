[Components](README.md) / Services

# Publish a reusable method

A Service owns a public contract. Callers import the contract and depend on a compatible version. Only one active Service can provide a given method.

## Define the contract

Share a small TypeScript module like [example/contracts.ts](../../../example/contracts.ts). Keep its release version independent from implementation details.

```ts
import type { Operation } from "@bay-zero/contracts";

export type WordsApi = {
  "demo.words.v1.echo": Operation<{ text: string }, string>;
};
```

In a Service entry using the [example helper](../../../example/runtime.ts), register the exact same key. The import below assumes a file directly under `scratch/`.

```ts
import { serve, action, text } from "../example/runtime";

await serve(() => ({
  actions: {
    "demo.words.v1.echo": action(text, async (input) => input.text),
  },
}));
```

Use the [manifest template](../reference/manifest.md). The caller lists `"demo.words.v1.echo": "^1.0.0"` in dependencies and `"demo.words.v1.echo"` in permissions. Pass `WordsApi` as the generic to `serve` in the caller, then use this inside its action.

```ts
const reply = await sdk.call("demo.words.v1.echo", input, {
  signal,
  timeoutMs: 3000,
});
```

A breaking change to input, output or semantics needs a new method major such as `demo.words.v2.echo`. Keep both routes available during migration if old callers still need the old version. Check their declared package ranges as well.

## Delegate an implementation

See the [Service handler](../../../example/Service/main.ts) and [manifest](../../../example/Service/bay.json). It imports only the Provider API, forwards the cancellation signal and names one method. The installation selection lives in [Provider settings](providers.md). A dependency orders startup. It supplies no permission on its own.

Use initialization for [configuration](../guides/configuration.md), a lifecycle hook for subscriptions, and a distinct [job handler](../guides/background-work.md) for scheduled work.
