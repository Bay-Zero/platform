[Getting started](README.md) / First App

# Write a one-method App

This exercise adds a single string operation with no outbound permissions. Run the commands from a checkout prepared in [Getting started](README.md). Use a new `scratch` folder at the repository root. The example imports a local helper so you can focus on the handler.

```sh
mkdir -p scratch/bundle
cp example/App/index.html scratch/bundle/index.html
```

The copied HTML is the repository's plain test form. Workspace requires a reviewed entry even for HTTP calls. You won't need to open a browser.

## Define the action

Save as `scratch/main.ts`.

```ts
import { action, serve, text } from "../example/runtime";

await serve(() => ({
  actions: {
    "demo.words.v1.upper": action(text, async ({ text }) => text.toUpperCase()),
  },
}));
```

The [helper](../../../example/runtime.ts) accepts exactly one nonempty string field of at most 2,048 JavaScript code units. It checks input on local calls and supplies the validator required for Workspace. These are sample bounds. Pick limits suited to your operation.

## Describe the bundle

Save as `scratch/bundle/bay.json`.

```json
{
  "schema": 1,
  "id": "demo.words",
  "kind": "app",
  "version": "1.0.0",
  "start": ["bun", "main.js"],
  "dependencies": {},
  "capabilities": ["demo.words.v1.upper"],
  "permissions": [],
  "frontend": "index.html",
  "frontendMethods": ["demo.words.v1.upper"]
}
```

```sh
bun build scratch/main.ts --target=bun --outfile=scratch/bundle/main.js
```

Only the three files inside `scratch/bundle` go to the host. Running `main.js` directly would leave it waiting for the host's private startup message.

## Make the first call

Use a fresh development Bay and a trusted local client. The [local session guide](../guides/local-session.md) defines the `post` helper and starts the server. Append this block to that guide's client file **before** running it. Review the copied HTML and manifest first.

```ts
import { resolve } from "node:path";

const { id, revision } = await post<{ id: string, revision: string }>("/admin/stage", {
  directory: resolve("scratch/bundle"),
});
await post("/admin/install", { id, revision, grants: [] });
await post("/admin/resources", {
  id, budget: { cpu: 0.25, memory: 134217728, tasks: 64, descriptors: 1024 },
});
await post("/admin/activate", { id });
const { digest, methods } = await post<{ digest: string, methods: string[] }>("/admin/frontend/review", { id });
const method = "demo.words.v1.upper";
if (methods.length !== 1 || methods[0] !== method) throw Error("Unexpected API");
await post("/admin/frontend/approve", { id, digest });
const result = await post("/workspace/call", {
  id, digest, method, input: { text: "hello" },
});
console.log(result);
await post("/admin/deactivate", { id });
await post("/admin/uninstall", { id });
await post("/revoke", {});
```

Expect `HELLO`. The process budget is a small example for this test. Tune it for the host. To test rejection, repeat the exercise with an empty string on another disposable Bay. A failed request stops the script, so follow the server cleanup instructions even on failure.

**Next** · [Add a Service call](../components/services.md) · [Store user data](../guides/storage.md) · [Understand each manifest field](../reference/manifest.md)
