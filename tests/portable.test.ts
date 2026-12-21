import { test, afterAll, expect } from "bun:test";
import { bootstrap, router, storage } from "@bay-zero/core";
import { table, connect } from "@bay-zero/sdk";
import { execute, type DatabaseApi, type Schema } from "@bay-zero/contracts";
import { temporaryPostgres } from "./postgres-fixture";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
const bin = process.env.BAY_PG_BIN;
const pg = bin ? await temporaryPostgres(bin) : undefined;
afterAll(() => pg?.stop());
for (const kind of ["sqlite", "postgres"]) {
  test.skipIf(kind === "postgres" && !pg)(
    kind + " portable conformance",
    async () => {
      const root = mkdtempSync(join(tmpdir(), "bay-port-"));
      const address =
        kind === "sqlite" ? join(root, "test.db") : await pg!.database();
      const r = router();
      const { db, close } = await bootstrap(r, address);
      try {
        const name = "demo.parent",
          child = "demo.child";
        const parent: Schema = {
          name,
          scope: "user",
          version: 1,
          columns: {
            id: { type: "text" },
            number: { type: "integer" },
            enabled: { type: "boolean" },
            stamp: { type: "timestamp" },
            amount: { type: "double" },
            bytes: { type: "bytes" },
            json: { type: "json" },
          },
          indexes: [{ columns: ["number"], unique: true }],
        };
        await db.migrate(parent);
        const foreign: Schema = {
          name: child,
          version: 1,
          scope: "user",
          columns: { id: { type: "text" }, parent: { type: "text" } },
          foreignKeys: [{ column: "parent", table: name }],
        };
        await db.migrate(foreign);
        const p = {
          connection: "c",
          actor: "u",
          delegation: "",
          shared: new Set<string>(),
          grants: new Set(
            [name, child].flatMap((t) =>
              ["select", "insert", "update", "delete"].map((k) => t + ":" + k),
            ),
          ),
        };
        await db.setQuota("app", 25, 12);
        const scoped = {
          ...p,
          grants: new Set(
            ["insert", "update", "delete", "select"].map(
              (k) => "demo.meter:" + k,
            ),
          ),
        };
        const meter = table<{ id: string; data: string }>("demo.meter");
        const schema: Schema = {
          name: "demo.meter",
          installation: "app",
          version: 1,
          scope: "user",
          columns: { id: { type: "text" }, data: { type: "text" } },
        };
        await db.migrate(schema);
        const entry = meter.insert({ id: "a", data: "é" });
        await db.query(scoped, entry);
        expect(await db.usage("app", scoped.actor)).toBe(11);
        await expect(
          db.query(scoped, meter.update(meter.eq("id", "a"), { data: "long" })),
        ).rejects.toThrow("quota");
        await db.query({ ...scoped, actor: "another" }, entry);
        await expect(
          db.query({ ...scoped, actor: "third" }, entry),
        ).rejects.toThrow("quota");
        expect(await db.usage("app")).toBe(22);
        const transaction = await db.begin(scoped);
        await db.query(scoped, meter.delete(meter.eq("id", "a")), transaction);
        await db.finish(scoped, transaction, false);
        expect(await db.usage("app")).toBe(22);
        await db.migrate({
          ...schema,
          version: 2,
          columns: {
            ...schema.columns,
            note: { type: "text", nullable: true },
          },
        });
        await db.query(scoped, meter.delete(meter.eq("id", "a")));
        expect(await db.usage("app")).toBe(11);
        expect(await db.usage("app", scoped.actor)).toBe(0);
        const value = {
          id: "p",
          number: 42,
          enabled: true,
          stamp: 1700000000000,
          amount: 0.25,
          bytes: "YQ==",
          json: '{"k":true}',
        };
        const t = table<typeof value>(name),
          u = table<{ id: string; parent: string }>(child);
        await db.query(p, t.insert(value));
        expect(await db.query(p, t.select())).toEqual([value]);
        await expect(
          db.query(p, t.insert({ ...value, id: "other" })),
        ).rejects.toThrow();
        await expect(
          db.query({ ...p, actor: "b" }, u.insert({ id: "x", parent: "p" })),
        ).rejects.toThrow();
        await db.query(p, u.insert({ id: "x", parent: "p" }));
        const rows = await db.query(p, {
          ...u.select(u.eq("id", "x")),
          join: { kind: "inner", table: name, left: "parent", right: "id" },
        });
        expect(rows[0]?.["joined.number"]).toBe(42);
        const [x, y] = await Promise.all([db.begin(p), db.begin(p)]);
        await db.query(p, t.update(t.eq("number", 42), { number: 43 }), x);
        expect((await db.query(p, t.select(), y))[0]?.number).toBe(42);
        await db.finish(p, x, false);
        await db.finish(p, y, true);
        const key = r.issue({
          name: "test-storage",
          grants: new Set([execute]),
          provides: new Set(),
        });
        const peer = connect<DatabaseApi>(r.url, key);
        try {
          while (!peer.ready) await Bun.sleep(5);
          const dropped = storage({
            call: async (method, params) => {
              const result = await peer.call(method, params);
              if (params.command.op === "commit") {
                peer.close();
                throw Error("reply lost");
              }
              return result;
            },
          });
          await dropped.migrate(parent);
          const h = await dropped.begin(p);
          await dropped.query(
            p,
            t.insert({ ...value, id: "lost", number: 99 }),
            h,
          );
          await expect(dropped.finish(p, h, true)).rejects.toThrow(
            "unknown commit outcome",
          );
          expect(await db.query(p, t.select(t.eq("id", "lost")))).toHaveLength(
            1,
          );
          await db.query(p, t.delete(t.eq("id", "lost")));
        } finally {
          peer.close();
          r.revoke(key);
        }
        await expect(
          db.migrate({
            ...parent,
            version: 2,
            columns: { ...parent.columns, bad: { type: "integer" } },
          }),
        ).rejects.toThrow();
        await db.migrate({
          ...parent,
          version: 2,
          columns: {
            ...parent.columns,
            note: { type: "text", nullable: true },
          },
        });
        expect(await db.query(p, t.select())).toEqual([
          { ...value, note: null },
        ]);
      } finally {
        await close();
        await r.stop();
        rmSync(root, { recursive: true });
      }
    },
  );
}
