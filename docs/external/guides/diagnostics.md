[Guides](README.md) / Diagnostics

# Explain failures without leaking data

Use telemetry to see how a component behaves. Use audit for attributable actions. Neither replaces your application database. See the [types](../../../packages/contracts/operations.ts) and [example submissions](../../../example/App/main.ts).

## Submit an observation

Request `bay.operations.v1.submit`. Choose a stable lowercase dotted name under your manifest ID, such as `example.app.request`. Each call takes `kind`, `name` and the fields below.

| Kind | Other fields | Example measurement |
| --- | --- | --- |
| log | `level` of info, warn or error | A validation failure |
| counter | numeric `value` | Items processed |
| gauge | numeric `value` | Current queue length |
| histogram | numeric `value` | Observed payload bytes |
| health | boolean `healthy` | Dependency reachable |
| trace | `durationMs`, boolean `error` | One timed operation |

Core supplies attribution and trace context. Keep cardinality low. Never put customer text, passwords, user IDs, filenames or tokens into metric names. Operators can inspect aggregate statistics and query observations. Avoid unbounded local buffers if reporting fails.

## Report an action

```ts
const report = await sdk.call("bay.audit.v1.record", {
  action: "example.app.export",
  outcome: "success",
  attributes: { count: 3 },
});
```

Use a namespaced action, an outcome of `success`, `failure` or `denial`, and optional safe `target` and `scope` identifiers. The instance policy controls collection and allowed attributes. A disabled action returns `{id: null}`. Treat reports as potentially retained data.

With `bay.audit.v1.query`, filter by action, time range or correlation. Continue using the returned `after` cursor until absent. A component sees only its own reports and, in a delegated call, only those for the acting user. Appearing as a target grants no visibility. External Apps cannot access audit. Instance queries, export, retention policy and Core security records are Admin concerns.
