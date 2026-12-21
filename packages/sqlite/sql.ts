import type { Database } from "bun:sqlite";
import type { Schema, Authorized, Row } from "@bay-zero/contracts";
import { migration, compile } from "@bay-zero/sql";
function read(db: Database, name: string): Schema | undefined {
  const prev = db.query("SELECT spec FROM _schemas WHERE name=?").get(name) as {
    spec: string;
  } | null;
  return prev ? JSON.parse(prev.spec) : undefined;
}
export function migrate(db: Database, s: Schema, restore = false) {
  for (const statement of migration(s, read(db, s.name), false, restore))
    db.run(statement);
  db.run("INSERT OR REPLACE INTO _schemas VALUES (?,?)", [
    s.name,
    JSON.stringify(s),
  ]);
}
export function query(db: Database, plan: Authorized) {
  const { sql, args } = compile(
    plan,
    plan.query.join ? read(db, plan.query.join.table) : undefined,
  );
  if (plan.query.action === "select")
    return db.query(sql).all(...args) as Row[];
  db.query(sql).run(...args);
  return [];
}
