import { table } from "@bay-zero/sdk";
import type { storage } from "../storage";
import type { Job } from "../scheduler";
const name = "core.jobs";
const jobs = table<{ id: string; data: string; due: number }>(name);
const audit = table<{ id: string; data: string }>("audit.records");
type Database = ReturnType<typeof storage>;
const principal = () => ({
  connection: crypto.randomUUID(),
  actor: "restore",
  delegation: "",
  shared: new Set<string>(),
  grants: new Set([name + ":select", name + ":update", "audit.records:insert"]),
});
// Run only on a verified, isolated destination, before any runtime can connect.
export async function holdRestored(db: Database) {
  const p = principal();
  const purge = new Set([
    "auth.sessions",
    "auth.devices",
    "core.endpoints",
    "auth.recovery",
  ]);
  const affected = [...purge, name, "core.external", "core.config"];
  const schemas = await db.exclusive(async (io) => {
    const result = [];
    for await (const frame of io.snapshot())
      if (frame.kind === "schema" && affected.includes(frame.schema.name))
        result.push(frame.schema);
    return result;
  });
  for (const schema of schemas) {
    const key = schema.name;
    await db.migrate(schema);
    if (key !== name) {
      p.grants.add(key + ":delete");
      await db.query(p, {
        action: "delete",
        table: key,
        ...(!purge.has(key) && {
          where:
            key === "core.config"
              ? { column: "id", op: "=", value: "emergency" }
              : {
                  op: "and",
                  terms: [
                    { column: "id", op: ">=", value: "app." },
                    { column: "id", op: "<", value: "app/" },
                  ],
                },
        }),
      });
      continue;
    }
    let cursor = "";
    for (;;) {
      const page = await db.query(p, {
        ...jobs.select({ column: "id", op: ">", value: cursor }),
        limit: 8,
      });
      if (!page.length) break;
      for (const row of page) {
        cursor = String(row.id);
        const job: Job = JSON.parse(String(row.data));
        if (job.state === "running") {
          job.state = "unknown";
          if (job.attempt) job.lastUnknown = job.attempt;
        } else if (job.state === "pending" || job.state === "paused")
          job.state = "held";
        else continue;
        if (job.state === "unknown") job.due = Number.MAX_SAFE_INTEGER;
        await db.query(
          p,
          jobs.update(jobs.eq("id", cursor), {
            data: JSON.stringify(job),
            due: Number.MAX_SAFE_INTEGER,
          }),
        );
      }
    }
  }
}
export function reviewQueue(db: Database) {
  const p = principal();
  return async (
    action: string,
    body: Record<string, unknown>,
    actor: { id: string; role: string },
  ) => {
    if (actor.role !== "Admin") throw Error("denied");
    if (action === "list") {
      const page = await db.query(p, {
        ...jobs.select(jobs.eq("due", Number.MAX_SAFE_INTEGER)),
        offset: (body.offset ?? 0) as number,
        limit: 8,
      });
      const held = page
        .map((row) => JSON.parse(String(row.data)) as Job)
        .filter((j) => j.state === "held" || j.state === "unknown")
        .map(
          ({
            id,
            source,
            origin,
            method,
            target,
            user,
            state,
            due,
            attempts,
          }) => ({
            id,
            source,
            origin,
            method,
            target,
            user,
            state,
            due,
            attempts,
          }),
        );
      return { held, scanned: page.length };
    }
    if (action !== "resume" || typeof body.id !== "string")
      throw Error("bad request");
    const h = await db.begin(p);
    try {
      const where = jobs.eq("id", body.id),
        [row] = await db.query(p, jobs.select(where), h);
      if (!row) throw Error("missing");
      const job: Job = JSON.parse(String(row.data));
      if (job.state !== "held") throw Error("not held");
      job.state = "pending";
      await db.query(
        p,
        jobs.update(where, { due: job.due, data: JSON.stringify(job) }),
        h,
      );
      await db.query(
        p,
        audit.insert({
          id: crypto.randomUUID(),
          data: JSON.stringify({
            action: "restore.resume",
            actor: actor.id,
            outcome: "success",
            target: job.id,
            source: "core",
            version: 1,
            timestamp: Date.now(),
            correlation: crypto.randomUUID(),
          }),
        }),
        h,
      );
    } catch (e) {
      await db.finish(p, h, false).catch(() => {});
      throw e;
    }
    await db.finish(p, h, true);
    return {};
  };
}
