import type { Command, Row, Schema } from "@bay-zero/contracts";
export type Frame =
  | { kind: "schema"; schema: Schema }
  | { kind: "row"; table: string; row: Row }
  | { kind: "quota"; owner: string; total: number; perUser: number };
type Send = (command: Command) => Promise<Row[]>;
export function logical(send: Send, validate: (s: Schema) => void) {
  async function* scan(table: string, limit: number) {
    for (let offset = 0; ;) {
      const rows = await send({ op: "snapshot", table, offset, limit });
      // Providers can end a page early to fit the RPC byte budget.
      if (!rows.length) return;
      yield* rows;
      offset += rows.length;
      limit = rows.length;
    }
  }
  async function* snapshot(page = 8): AsyncGenerator<Frame> {
    const pending = new Map<string, Schema>();
    for await (const row of scan("_schemas", page)) {
      const schema: Schema = JSON.parse(String(row.spec));
      validate(schema);
      pending.set(schema.name, schema);
    }
    while (pending.size) {
      const next = [...pending.values()].find(
        (s) => !s.foreignKeys?.some((f) => pending.has(f.table)),
      );
      if (!next) throw Error("schema cycle");
      pending.delete(next.name);
      yield { kind: "schema", schema: next };
      for await (const row of scan(next.name, page)) {
        const canonical: Row = { scope: row.scope! };
        for (const [key, column] of Object.entries(next.columns)) {
          const value = row[key]!;
          canonical[key] =
            value !== null && column.type === "boolean"
              ? Boolean(value)
              : value;
        }
        yield { kind: "row", table: next.name, row: canonical };
      }
    }
    for await (const row of scan("_limits", page))
      yield {
        kind: "quota",
        owner: String(row.owner),
        total: Number(row.total),
        perUser: Number(row.per_user),
      };
  }
  async function restore(frames: AsyncIterable<Frame>) {
    for (const table of ["_schemas", "_limits"])
      if ((await send({ op: "snapshot", table, offset: 0, limit: 1 })).length)
        throw Error("destination not empty");
    let current: Schema | undefined;
    for await (const f of frames) {
      if (f.kind === "schema") {
        validate(f.schema);
        await send({ op: "restoreSchema", schema: f.schema });
        current = f.schema;
      } else if (f.kind === "quota") {
        await send({
          op: "limits",
          owner: f.owner,
          total: f.total,
          perUser: f.perUser,
        });
      } else if (f.kind === "row" && current?.name === f.table) {
        const { scope, ...values } = f.row;
        if (
          typeof scope !== "string" ||
          !scope ||
          (current.scope === "instance" && scope !== "instance")
        )
          throw Error("bad scope");
        await send({
          op: "query",
          plan: {
            query: { table: f.table, action: "insert", values },
            scopes: { [f.table]: [scope] },
          },
        });
      } else throw Error("bad snapshot");
    }
  }
  return { snapshot, restore };
}
