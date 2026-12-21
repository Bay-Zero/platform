[Components](README.md) / Installed Apps

# Expose an action to Workspace

Start with the [one-method App](../getting-started/first-app.md). The backend owns validation and business logic. A trusted host client can test an approved method without rendering anything.

## Open a method deliberately

Register the handler, declare its full name in `capabilities`, and include it in `frontendMethods` only if a signed-in user should be able to invoke it. Give the action an external validator. The method must start with the App manifest ID followed by a dot. Keep privileged actions out of this list.

An Admin inspects the HTML in the staged source and checks the method list returned by `/admin/frontend/review`. Approval binds the installation, revision, method list and exact HTML bytes. A changed entry needs review again. Revocation interrupts outstanding calls on a best-effort basis.

## Call from a trusted host

1. POST `{}` to `/workspace/list` with a user session. Take `id`, `digest` and an allowed method from the selected entry.
2. POST `{id, digest, method, input}` to `/workspace/call`. Input must be an object. Read the JSON response directly.
3. If the digest is stale, refresh the list and check approval. Avoid replaying an uncertain write.

The list describes approved active Apps. Check runtime readiness separately when diagnosing a failure. A backend with no frontend entry has no Workspace listing.

## Optional temporary bridge

The [test HTML](../../../example/App/index.html) is a single self-contained document. It runs in an opaque-origin sandbox with scripts enabled. Use inline script and style. Direct network access, normal App cookies and persistent browser storage are unavailable.

Accept a one-time message from `parent` containing `bay.workspace.v1` and a transferred MessagePort. Send `{id: 1, method: "demo.words.v1.upper", input: {text: "hi"}}` over that port. Use a fresh safe integer per request and match replies by ID. The host chooses the installation and digest. Keep user credentials, connection tokens and arbitrary URLs out of this channel.

See [HTTP requests](../reference/http.md) and [file ownership](../guides/files.md).
