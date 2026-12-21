import { SQL } from "bun";
import { connect } from "@bay-zero/sdk";
import {
  execute,
  type Command,
  type Reply,
  type Schema,
  type Row,
} from "@bay-zero/contracts";
import {
  snapshotPage,
  snapshotSQL,
  quotaDDL,
  compile,
  migration,
} from "@bay-zero/sql";
const { url, token, path, capacity } = JSON.parse(await Bun.stdin.text());
const pool = new SQL(path, { max: capacity + 1, bigint: true });
await pool.unsafe(
  "CREATE TABLE IF NOT EXISTS _schemas(name TEXT PRIMARY KEY, spec TEXT NOT NULL)",
);
for (const sql of quotaDDL) await pool.unsafe(sql);
type Connection = Awaited<ReturnType<typeof pool.reserve>>;
const active = new Map<
  string,
  {
    db: Connection;
    timer: Timer;
    deadline: number;
    idleMs: number;
    expires: number;
  }
>();
async function read(db: SQL, name: string): Promise<Schema | undefined> {
  const [row] = await db.unsafe("SELECT spec FROM _schemas WHERE name=$1", [
    name,
  ]);
  return row ? JSON.parse(row.spec) : undefined;
}
async function end(handle: string, commit: boolean) {
  const h = active.get(handle);
  if (!h) return;
  active.delete(handle);
  clearTimeout(h.timer);
  try {
    await h.db.unsafe(commit ? "COMMIT" : "ROLLBACK");
  } finally {
    h.db.release();
  }
}
function expiry(handle: string, ms: number) {
  return setTimeout(() => {
    end(handle, false).catch(() => {});
  }, ms);
}
async function run(c: Command): Promise<Reply> {
  try {
    if (c.op === "snapshot") {
      const rows = (await pool.unsafe(
        snapshotSQL(c.table, c.offset, c.limit, true),
      )) as Row[];
      for (const row of rows)
        for (const k of Object.keys(row))
          if (typeof row[k] === "bigint") row[k] = Number(row[k]);
      return snapshotPage(rows);
    }
    if (c.op === "usage") {
      const [row] = await pool.unsafe(
        "SELECT used FROM _usage WHERE owner=$1 AND subject=$2",
        [c.owner, c.subject],
      );
      return { ok: true, rows: [{ used: Number(row?.used ?? 0) }] };
    }
    if (c.op === "limits")
      await pool.unsafe(
        "INSERT INTO _limits VALUES($1,$2,$3) ON CONFLICT(owner) DO UPDATE SET total=excluded.total,per_user=excluded.per_user",
        [c.owner, c.total, c.perUser],
      );
    else if (c.op === "migrate" || c.op === "restoreSchema") {
      await pool.begin(async (db) => {
        for (const stmt of migration(
          c.schema,
          await read(db, c.schema.name),
          true,
          c.op === "restoreSchema",
        ))
          await db.unsafe(stmt);
        await db.unsafe(
          "INSERT INTO _schemas VALUES ($1,$2) ON CONFLICT(name) DO UPDATE SET spec=excluded.spec",
          [c.schema.name, JSON.stringify(c.schema)],
        );
      });
    } else if (c.op === "begin") {
      if (active.size >= capacity || active.has(c.handle))
        return { ok: false, reason: "capacity" };
      const db = await pool.reserve();
      try {
        await db.unsafe("BEGIN ISOLATION LEVEL SERIALIZABLE");
        await db.unsafe("SELECT set_config('statement_timeout',$1,true)", [
          String(c.totalMs),
        ]);
      } catch (e) {
        await db.unsafe("ROLLBACK").finally(() => db.release());
        throw e;
      }
      const ms = Math.min(c.idleMs, c.totalMs);
      active.set(c.handle, {
        db,
        timer: expiry(c.handle, ms),
        deadline: performance.now() + c.totalMs,
        idleMs: c.idleMs,
        expires: performance.now() + ms,
      });
    } else {
      const h = c.handle ? active.get(c.handle) : undefined;
      if (c.handle && (!h || performance.now() >= h.expires)) {
        await end(c.handle, false);
        return { ok: false, reason: "expired" };
      }
      if (c.op === "query") {
        const db = h?.db ?? pool;
        const join = c.plan.query.join;
        const { sql, args } = compile(
          c.plan,
          join ? await read(db, join.table) : undefined,
          true,
        );
        const rows = (await db.unsafe(sql, args)) as Row[];
        if (h && c.handle) {
          clearTimeout(h.timer);
          h.expires = Math.min(h.deadline, performance.now() + h.idleMs);
          h.timer = expiry(c.handle, h.expires - performance.now());
        }
        for (const row of rows)
          for (const k of Object.keys(row))
            if (typeof row[k] === "bigint") row[k] = Number(row[k]);
        return { ok: true, rows: Array.from(rows) };
      }
      await end(c.handle, c.op === "commit");
    }
    return { ok: true, rows: [] };
  } catch (e) {
    if ("handle" in c && c.handle) await end(c.handle, false).catch(() => {});
    if (String(e).includes("quota exceeded"))
      return { ok: false, reason: "quota" };
    const code = (e as { errno?: string }).errno;
    if (code === "40001" || code === "40P01")
      return { ok: false, reason: "conflict" };
    if (c.op === "commit") throw Error("uncertain");
    return { ok: false, reason: "invalid" };
  }
}
connect(url, token, {
  [execute]: async (params) => run((params as { command: Command }).command),
});
