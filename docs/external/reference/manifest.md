[Reference](README.md) / Manifest

# bay.json

Place one JSON object at the bundle root. This is the complete manifest for the [small Service](../components/services.md).

```json
{
  "schema": 1,
  "id": "demo.words",
  "kind": "service",
  "version": "1.0.0",
  "start": ["bun", "main.js"],
  "dependencies": {},
  "capabilities": ["demo.words.v1.echo"],
  "permissions": []
}
```

## Required fields

| Field | Meaning |
| --- | --- |
| `schema` | Numeric manifest format version, currently 1 |
| `id` | Stable package name. Prefer a unique lowercase dotted namespace |
| `kind` | Exactly `app`, `service` or `provider` |
| `version` | Semantic version of this component |
| `start` | Nonempty argument array with the executable first |
| `dependencies` | Map of required installed methods to semver ranges on the implementing component |
| `capabilities` | Inbound methods this process may register |
| `permissions` | Requested outbound methods and [special grants](rpc.md) |

Keep the empty object and arrays when there are no entries. Use dependencies for installed components. Embedded Core methods need permissions only. Missing dependencies, incompatible versions and cycles can block startup.

## Optional fields

| Field | Meaning |
| --- | --- |
| `build` | Command array to run after approval during installation |
| `jobs` | Subset of capabilities eligible for scheduled work |
| `idempotent` | Subset of capabilities that support safe retries with stable keys |
| `frontend` | App-only relative HTML path. Use plain path segments such as `web/index.html` |
| `frontendMethods` | Subset of capabilities under the App ID, available after frontend approval. Requires `frontend` |

Unknown fields and duplicate entries in name arrays are rejected. Each identifier segment starts with a letter and continues with letters, digits, underscores or hyphens. RPC names also require a positive major and a final action, for example `demo.words.v1.echo`. Use lowercase identifiers for compatibility with telemetry. Commands are executable and arguments, so shell interpolation is unnecessary.

## Check locally

From the repository root, replace the path with your bundle.

```sh
bun -e 'import { parseManifest } from "./packages/contracts"; console.log(parseManifest(await Bun.file("example/dist/App/bay.json").text()).id)'
```

Parsing checks shape. Stage and activate on an isolated host to verify executable paths, dependencies, grants, validators and readiness. Compare the [App](../../../example/App/bay.json), [Service](../../../example/Service/bay.json) and [Provider](../../../example/Provider/bay.json) manifests.
