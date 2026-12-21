import { isDeepStrictEqual } from "node:util";
import { quotaTriggers } from "./quota";
export { quotaDDL } from "./quota";
import {
  defaults,
  type Row,
  type Reply,
  type Schema,
  type Filter,
  type Authorized,
  type Value,
} from "@bay-zero/contracts";
function quote(name: string) {
  if (!/^[a-zA-Z][a-zA-Z0-9_.]*$/.test(name)) throw Error("invalid identifier");
  return '"' + name + '"';
}
export function migration(
  s: Schema,
  old: Schema | undefined,
  pg = false,
  restore = false,
) {
  const name = quote(s.name);
  const statements: string[] = [];
  if (old) {
    if (isDeepStrictEqual(old, s)) return statements;
    if (
      s.installation !== old.installation ||
      s.version !== old.version + 1 ||
      s.scope !== old.scope
    )
      throw Error("incompatible schema");
    for (const [k, v] of Object.entries(old.columns))
      if (JSON.stringify(v) !== JSON.stringify(s.columns[k]))
        throw Error("destructive migration");
  } else if (!restore && s.version !== 1) throw Error("missing migration");
  const fields = [];
  for (const [k, v] of Object.entries(s.columns)) {
    const type = {
      integer: pg ? "BIGINT" : "INTEGER",
      timestamp: pg ? "BIGINT" : "INTEGER",
      double: pg ? "DOUBLE PRECISION" : "REAL",
      text: "TEXT",
      boolean: pg ? "BOOLEAN" : "INTEGER",
      bytes: "TEXT",
      json: "TEXT",
    }[v.type];
    const field = quote(k) + " " + type + (v.nullable ? "" : " NOT NULL");
    if (!old) fields.push(field);
    else if (!Object.hasOwn(old.columns, k)) {
      if (!v.nullable) throw Error("backfill required");
      statements.push("ALTER TABLE " + name + " ADD COLUMN " + field);
    }
  }
  if (!old)
    statements.push(
      "CREATE TABLE " +
        name +
        ' ("scope" TEXT NOT NULL,' +
        fields.join(",") +
        (s.foreignKeys ?? [])
          .map(
            (f) =>
              ',FOREIGN KEY ("scope",' +
              quote(f.column) +
              ") REFERENCES " +
              quote(f.table) +
              ' ("scope","id")',
          )
          .join("") +
        ', PRIMARY KEY("scope","id"))' +
        (pg ? "" : " STRICT"),
    );

  if (
    old &&
    JSON.stringify([old.indexes, old.foreignKeys]) !==
      JSON.stringify([s.indexes, s.foreignKeys])
  )
    throw Error("unsupported constraint migration");
  if (!old)
    for (const [i, index] of (s.indexes ?? []).entries()) {
      statements.push(
        "CREATE " +
          (index.unique ? "UNIQUE " : "") +
          "INDEX " +
          quote(s.name + ".idx" + i) +
          " ON " +
          name +
          " (scope," +
          index.columns.map(quote).join(",") +
          ")",
      );
    }
  return [...statements, ...quotaTriggers(s, pg)];
}
export function compile(
  { query: q, scopes }: Authorized,
  joined?: Schema,
  pg = false,
) {
  const args: Value[] = [];
  const bind = (v: Value) => {
    args.push(v);
    return pg ? "$" + args.length : "?";
  };
  const scope = (name: string) =>
    '"scope" IN (' + scopes[name]!.map(bind).join(",") + ")";
  function filter(f: Filter): string {
    if ("terms" in f)
      return (
        "(" + f.terms.map(filter).join(f.op === "and" ? " AND " : " OR ") + ")"
      );
    const col = quote(f.column);
    if (f.value === null)
      return col + (f.op === "=" ? " IS NULL" : " IS NOT NULL");
    if (!["=", "!=", "<", ">", "<=", ">="].includes(f.op)) throw Error();
    return col + " " + f.op + " " + bind(f.value);
  }
  const name = quote(q.table);
  const keys = Object.keys(q.values ?? {});
  const values = () => keys.map((k) => bind(q.values![k]!));
  let sql = "";
  if (q.action === "select") {
    const source = (table: string) =>
      "(SELECT * FROM " + quote(table) + " WHERE " + scope(table) + ")";
    sql =
      "SELECT " +
      (q.columns ? q.columns.map((k) => "a." + quote(k)).join(",") : "a.*");
    if (q.join) {
      if (!joined) throw Error("missing join schema");
      for (const k of Object.keys(joined.columns))
        sql += ",b." + quote(k) + " AS " + quote("joined." + k);
    }
    sql +=
      " FROM (SELECT * FROM " +
      source(q.table) +
      " scoped" +
      (q.where ? " WHERE " + filter(q.where) : "") +
      ") a";
    if (q.join)
      sql +=
        (q.join.kind === "left" ? " LEFT" : " INNER") +
        " JOIN " +
        source(q.join.table) +
        " b ON a." +
        quote(q.join.left) +
        "=b." +
        quote(q.join.right);
    sql +=
      " ORDER BY a.scope,a.id" +
      (q.join ? ",b.scope,b.id" : "") +
      " LIMIT " +
      bind(q.limit ?? 100) +
      " OFFSET " +
      bind(q.offset ?? 0);
  } else if (q.action === "insert") {
    sql =
      "INSERT INTO " +
      name +
      " (scope," +
      keys.map(quote).join(",") +
      ") VALUES (" +
      bind(scopes[q.table]![0]!) +
      "," +
      values().join(",") +
      ")";
  } else {
    sql =
      q.action === "delete"
        ? "DELETE FROM " + name
        : "UPDATE " +
          name +
          " SET " +
          keys.map((k) => quote(k) + "=" + bind(q.values![k]!)).join(",");
    sql +=
      " WHERE " + scope(q.table) + (q.where ? " AND " + filter(q.where) : "");
  }
  return { sql, args };
}

// The router always assigns a UUID to the Provider request. Reserve the exact
// JSON-RPC envelope and stop before the next row would exceed the wire limit.
const snapshotOverhead = Buffer.byteLength(
  JSON.stringify({
    jsonrpc: "2.0",
    id: "0".repeat(36),
    result: { ok: true, rows: [] },
  }),
);
export function snapshotPage(
  rows: Iterable<Row>,
  maxBytes = defaults.messageBytes,
): Reply {
  const page: Row[] = [];
  let bytes = snapshotOverhead;
  for (const row of rows) {
    bytes += Buffer.byteLength(JSON.stringify(row)) + (page.length ? 1 : 0);
    if (bytes > maxBytes) {
      if (!page.length) return { ok: false, reason: "capacity" };
      break;
    }
    page.push(row);
  }
  return { ok: true, rows: page };
}

export function snapshotSQL(
  table: string,
  offset: number,
  limit: number,
  pg = false,
) {
  if (
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    !Number.isSafeInteger(limit) ||
    limit < 1
  )
    throw Error("bad page");
  const order = pg ? ' COLLATE "C"' : " COLLATE BINARY";
  const sql =
    table === "_schemas"
      ? "SELECT spec FROM _schemas ORDER BY name" + order
      : table === "_limits"
        ? "SELECT * FROM _limits ORDER BY owner" + order
        : "SELECT * FROM " +
          quote(table) +
          " ORDER BY scope" +
          order +
          ",id" +
          order;
  return sql + " LIMIT " + limit + " OFFSET " + offset;
}
