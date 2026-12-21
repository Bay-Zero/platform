[Guides](README.md) / Configuration

# Change settings without restarting

The sample Service adds a configurable prefix to its echo reply. Its [schema](../../../example/Service/schema.json) is a separate document. An Admin posts `{id, schema}` to `/admin/schema` before activation. Copying a file into a bundle alone does not register it.

```json
{
  "version": 1,
  "fields": {
    "prefix": { "type": "string", "default": "" },
    "enabled": { "type": "boolean", "default": false },
    "key": { "type": "string", "secret": true, "required": true,
             "when": { "field": "enabled", "equals": true } }
  }
}
```

Fields support string, boolean or finite number values. Use `choices` for a closed list. A condition refers to an unconditional, nonsecret field. Secret fields cannot have defaults. Supply required active fields before activation. A schema change that reclassifies existing secrets may require migration.

## Read and refresh

Request `bay.configuration.v1.read` for snapshots and `bay.configuration.v1.changed` for change notices. During initialization use one watch per SDK connection.

```ts
const unwatch = await sdk.watchConfiguration(({ values, missing }) => {
  prefix = String(values.prefix ?? "");
});
```

The first snapshot is available when the watch resolves. Keep the returned function and call it in shutdown. Handle missing required values before using dependent features. A watch is process-wide. For a user-dependent snapshot, call `bay.configuration.v1.read` with `{}` inside the live handler and keep that result local to the call.

An Admin can POST `{id, patch: {prefix: "!"}}` to `/admin/settings`. Verify that the next refreshed echo returns `!abc` for `abc`. An Admin read with just `{id}` omits secret values. The component needs an additional `secret.key` grant to consume the sample field. Avoid logging snapshots or returning them to callers.

The schema's `user` flag marks override eligibility. The public user override path currently covers [Provider selection](../components/providers.md). There is no general component settings editor in this workflow.
