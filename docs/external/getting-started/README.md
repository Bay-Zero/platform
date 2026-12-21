[Developer home](../README.md) / Getting started

# Run your first call

The shortest path is a disposable integration test. It starts a local Bay on an unused port, creates a test account, installs three bundles, makes real calls and removes its temporary state. It never needs a session from your own Bay.

## 1. Prepare the checkout

Use Bun 1.5.0 from the repository root. Building and checking TypeScript work independently of the managed runtime. For the process test use Linux with a running systemd user manager and delegated resource controllers. OpenSSL enables the separate secure WebSocket test.

```sh
bun install --frozen-lockfile
bun run check
bun example/build.ts
```

Check for `bay.json` and `main.js` in each of `example/dist/App`, `example/dist/Service` and `example/dist/Provider`. Edit the source under `example/`. The next build replaces generated files.

## 2. Run the integration

```sh
BAY_SYSTEMD=1 bun test tests/examples.test.ts
```

Look for a pass on **Example interfaces through a disposable Bay**. A skipped case leaves process startup and routing unverified. A bundle-only pass is useful on machines without systemd. The [fixture](../../../tests/examples.test.ts) rebuilds into its own temporary directory.

## 3. Follow one request

Find the assertions for `call("provider", text)` in the fixture. The trusted test client posts the following JSON to `/workspace/call`, replacing the two placeholders with the installation ID and approved frontend digest.

```json
{
  "id": "<app installation ID>",
  "digest": "<approved digest>",
  "method": "example.app.v1.provider",
  "input": { "text": "abc" }
}
```

The HTTP response is the JSON string `"abc"`. Follow it through the [App](../../../example/App/main.ts), [Service](../../../example/Service/main.ts) and [Provider](../../../example/Provider/main.ts). The Service names the method. Core chooses the configured Provider. Compare the direct `echo` and `service` assertions to see the shorter paths.

The fixture also calls a registered method named `private`. That request must fail because the method is absent from the frontend allowlist. Successful login alone cannot open a route.

**Next** · [Write your own App](first-app.md) · [Choose a component type](../components/README.md) · [Troubleshoot a failed test](../guides/testing.md)
