import { text, byId, action, noArgs } from "../runtime";
import {
  record,
  type Client,
  type StorageApi,
  type Query,
} from "@bay-zero/contracts";
import { table } from "@bay-zero/sdk";
type Row = { id: string; text: string };
const edit = (v: unknown): v is Row =>
  record(v) && byId({ id: v.id }) && text({ text: v.text });
export function storage(sdk: Client<StorageApi>, namespace: string) {
  const name = namespace + ".rows",
    rows = table<Row>(name);
  const query = (query: Query) => sdk.call("bay.storage.v1.query", { query });
  return {
    async initialize() {
      await sdk.call("bay.storage.v1.migrate", {
        schema: {
          name,
          version: 1,
          scope: "user",
          columns: { id: { type: "text" }, text: { type: "text" } },
        },
      });
    },
    actions: {
      "example.app.v1.insert": action(text, async ({ text }) => {
        const row = { id: crypto.randomUUID(), text };
        await query(rows.insert(row));
        return row;
      }),
      "example.app.v1.select": noArgs(() => query(rows.select())),
      "example.app.v1.remove": action(byId, ({ id }) =>
        query(rows.delete(rows.eq("id", id))),
      ),
      "example.app.v1.update": action(edit, async ({ id, text }) => {
        const handle = await sdk.call("bay.storage.v1.begin", {});
        const where = rows.eq("id", id);
        try {
          const result = await sdk.call("bay.storage.v1.query", {
            handle,
            query: rows.select(where),
          });
          if (!result.length) throw Error("missing row");
          await sdk.call("bay.storage.v1.query", {
            handle,
            query: rows.update(where, { text }),
          });
        } catch (error) {
          await sdk.call("bay.storage.v1.rollback", { handle }).catch(() => {});
          throw error;
        }
        await sdk.call("bay.storage.v1.commit", { handle });
        return { id, text };
      }),
    },
  };
}
