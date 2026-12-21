import { quotaDDL, snapshotSQL, snapshotPage } from "@bay-zero/sql";
import { Database } from "bun:sqlite";

import { type Row, type Command, type Reply } from "@bay-zero/contracts";
import { migrate, query } from "./sql";
export function engine(path: string, capacity: number) {
  const open = () => {
    const db = new Database(path, { create: true, strict: true });
    db.run("PRAGMA foreign_keys=ON");
    return db;
  };
  const primary = open();
  primary.run("PRAGMA journal_mode=WAL");
  primary.run(
    "CREATE TABLE IF NOT EXISTS _schemas(name TEXT PRIMARY KEY, spec TEXT NOT NULL)",
  );
  for (const sql of quotaDDL) primary.run(sql);
  const handles = new Map<
    string,
    {
      db: Database;
      deadline: number;
      idleMs: number;
      expires: number;
      timer: Timer;
    }
  >();
  function end(id: string, commit = false) {
    const h = handles.get(id);
    if (!h) return;
    handles.delete(id);
    clearTimeout(h.timer);
    try {
      h.db.run(commit ? "COMMIT" : "ROLLBACK");
    } finally {
      h.db.close();
    }
  }
  function run(c: Command): Reply {
    try {
      if (c.op === "snapshot")
        return snapshotPage(
          primary
            .query<Row, []>(snapshotSQL(c.table, c.offset, c.limit))
            .iterate(),
        );
      if (c.op === "usage")
        return {
          ok: true,
          rows: primary
            .query("SELECT used FROM _usage WHERE owner=? AND subject=?")
            .all(c.owner, c.subject) as { used: number }[],
        };
      if (c.op === "limits")
        primary.run("INSERT OR REPLACE INTO _limits VALUES(?,?,?)", [
          c.owner,
          c.total,
          c.perUser,
        ]);
      else if (c.op === "migrate" || c.op === "restoreSchema")
        primary.transaction(() =>
          migrate(primary, c.schema, c.op === "restoreSchema"),
        )();
      else if (c.op === "begin") {
        if (handles.size >= capacity || handles.has(c.handle))
          return { ok: false, reason: "capacity" };
        const db = open();
        db.run("BEGIN");
        const deadline = performance.now() + c.totalMs;
        handles.set(c.handle, {
          db,
          deadline,
          idleMs: c.idleMs,
          expires: Math.min(deadline, performance.now() + c.idleMs),
          timer: setTimeout(() => end(c.handle), Math.min(c.idleMs, c.totalMs)),
        });
      } else {
        const h = c.handle ? handles.get(c.handle) : undefined;
        if (c.handle && (!h || performance.now() >= h.expires)) {
          end(c.handle);
          return { ok: false, reason: "expired" };
        }
        if (c.op === "query") {
          const rows = query(h?.db ?? primary, c.plan);
          if (h && c.handle) {
            clearTimeout(h.timer);
            h.expires = Math.min(h.deadline, performance.now() + h.idleMs);
            h.timer = setTimeout(
              () => end(c.handle!),
              Math.max(0, h.expires - performance.now()),
            );
          }
          return { ok: true, rows };
        }
        end(c.handle, c.op === "commit");
      }
      return { ok: true, rows: [] };
    } catch (e) {
      if ("handle" in c && c.handle) end(c.handle);
      return {
        ok: false,
        reason: String(e).includes("quota exceeded")
          ? "quota"
          : String(e).includes("locked")
            ? "conflict"
            : "invalid",
      };
    }
  }
  return {
    run,
    close() {
      for (const id of handles.keys()) end(id);
      primary.close();
    },
  };
}
