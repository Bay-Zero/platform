[Guides](README.md) / Files

# Upload, read and share a file

Use [FilesApi](../../../packages/contracts/files.ts) for control messages and [transfer](../../../packages/sdk/files.ts) for bytes. The acting user owns the file. The originating App is charged for its bytes even if a Service helps perform the upload.

## Upload from a handler

Import `transfer` from `@bay-zero/sdk`. With a validated small string and the handler's cancellation signal, run the three steps in order.

```ts
const bytes = new TextEncoder().encode(text);
const ticket = await sdk.call("bay.files.v1.upload", { size: bytes.byteLength });
await transfer(ticket, bytes, signal);
const metadata = await sdk.call("bay.files.v1.confirm", { id: ticket.id });
```

The first call reserves quota. Confirmation checks the stored byte length before making the file available. Use bytes, even for non-ASCII text. An expired or incomplete transfer cannot be confirmed. Pending uploads are cleaned up by the host. Store the confirmed ID. Keep the ticket's token out of URLs, logs and frontend messages.

## Read or remove

Request `bay.files.v1.metadata` with `{id}` to check size. Request `bay.files.v1.download` with the same input for a fresh ticket. Call `transfer(ticket, undefined, signal)` and stream the returned Response body. Bound the size before buffering a whole file. See [the small-text implementation](../../../example/App/files.ts).

The original App can call `bay.files.v1.delete` with `{id}` under the owner. Deleting a reference row alone leaves the file intact.

## Share between Apps

The owner can list files and grant another installation read access using [the owner HTTP routes](../reference/http.md#files). The other App still needs the file method grants and the same acting user. A reader cannot confirm, delete or re-share through the component API. Revoking the grant invalidates outstanding transfer access. Uninstalling an App leaves ownership with the user.
