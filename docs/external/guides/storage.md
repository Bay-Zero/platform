[Guides](README.md) / Storage

# Store and change structured records

Use [StorageApi](../../../packages/contracts/storage.ts) with the SDK's [table helper](../../../packages/sdk/table.ts). The same query tree runs on SQLite and PostgreSQL. Pass user input as values and keep table and column choices under your control.

## Declare ownership first

The runtime supplies an installation namespace. Append a lowercase table name to that value. During initialization call `bay.storage.v1.migrate` for each owned schema, including on subsequent starts. The host associates access with the live installation.

```ts
const name = namespace + ".rows";
await sdk.call("bay.storage.v1.migrate", {
  schema: {
    name, version: 1, scope: "user",
    columns: { id: { type: "text" }, text: { type: "text" } },
  },
});
```

- **user** isolates rows by acting account. Insert or query inside a user-authorized call. Initialization has no acting user.
- **instance** shares the installation's rows across callers. Enforce application access rules before returning data.
- **shared** requires explicit resource scopes. The managed component adapter currently provides no shared grants. Use a supported scope for a working integration.

Every table needs a non-null text ID unique within its scope. Use lowercase identifiers, reserve `scope` for Core, and declare nullable fields explicitly. Version one can define indexes, unique indexes and same-namespace, same-scope foreign keys to IDs. Follow-up migrations support nullable additions. Plan a separate data transition for destructive changes.

## Write and read

Import `table` from `@bay-zero/sdk`. In a handler with a validated string `text`, use the same `name` as above.

```ts
const rows = table<{ id: string; text: string }>(name);
const id = crypto.randomUUID();
await sdk.call("bay.storage.v1.query", {
  query: rows.insert({ id, text }),
});
const matches = await sdk.call("bay.storage.v1.query", {
  query: rows.select(rows.eq("id", id)),
});
```

Use `rows.update(where, {text})` and `rows.delete(where)` with explicit filters. IDs are immutable. Select supports `columns`, `limit` and `offset`. Combine comparisons with `{op: "and", terms: [filterA, filterB]}` or `or`. Use `=` or `!=` for null. A single inner or left equijoin uses `{table, left, right, kind}`. Both tables need access, both join columns need matching types, filters apply to the base table, and joined keys start with `joined.`.

## Keep dependent changes atomic

Follow [the update handler](../../../example/App/storage.ts). Begin with `{}`, then send the returned string as `handle` beside each `query`. Await each statement in order on the same connection and delegated call. On statement failure attempt rollback and preserve the original error. Commit once, outside that catch block.

Several handles can coexist within host and database limits. Each occupies a database connection. Avoid network calls while holding one. Idle and total deadlines apply. SQLite has one writer. PostgreSQL may abort a serializable transaction. A lost commit reply leaves the result uncertain. Reconcile by a stable record ID before trying again.

## Make data portable

Integers and UTC epoch milliseconds are safe JavaScript integers. Doubles must be finite. Use native booleans, canonical base64 for bytes and serialized JSON strings for JSON columns.

Quotas count declared fields including ID. Null costs zero, boolean one byte, integer, timestamp and double eight bytes each. Text, JSON and base64 cost four bytes plus UTF-8 length. User-scoped records count toward both installation and user limits. File bytes and physical disk space have separate limits. See [usage requests](../reference/http.md).
