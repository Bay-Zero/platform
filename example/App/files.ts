import { action, text, byId } from "../runtime";
import type { Client, FilesApi } from "@bay-zero/contracts";
import { transfer } from "@bay-zero/sdk";
export const files = (sdk: Client<FilesApi>) => ({
  actions: {
    "example.app.v1.upload": action(text, async ({ text }, signal) => {
      const bytes = new TextEncoder().encode(text);
      const ticket = await sdk.call(
        "bay.files.v1.upload",
        { size: bytes.length },
        { signal },
      );
      await transfer(ticket, bytes, signal);
      return sdk.call("bay.files.v1.confirm", { id: ticket.id }, { signal });
    }),
    "example.app.v1.metadata": action(byId, (input) =>
      sdk.call("bay.files.v1.metadata", input),
    ),
    "example.app.v1.download": action(byId, async (input, signal) => {
      const meta = await sdk.call("bay.files.v1.metadata", input, { signal });
      if (meta.size > 8192) throw Error("text file too large");
      const ticket = await sdk.call("bay.files.v1.download", input, { signal });
      return (await transfer(ticket, undefined, signal)).text();
    }),
    "example.app.v1.deleteFile": action(byId, (input) =>
      sdk.call("bay.files.v1.delete", input),
    ),
  },
});
