import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, rmSync } from "node:fs";
import { test, expect } from "bun:test";
import { bootstrap, router } from "@bay-zero/core";
import { table } from "@bay-zero/sdk";
import { temporaryPostgres } from "./postgres-fixture";
test.skipIf(!process.env.BAY_PG_BIN)(
  "logical snapshots preserve schemas, users, types, quotas and source in both directions",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "bay-migrate-"));
    const pg = await temporaryPostgres(process.env.BAY_PG_BIN!);
    const peers = [] as Array<() => Promise<void>>;
    async function create(uri: string) {
      const r = router(),
        b = await bootstrap(r, uri);
      peers.push(async () => {
        await b.close();
        await r.stop();
      });
      return b.db;
    }
    try {
      const a = await create(join(root, "a")),
        b = await create(await pg.database()),
        c = await create(join(root, "c"));
      const name = "demo.items",
        p = {
          connection: "one",
          actor: "u",
          delegation: "",
          shared: new Set<string>(),
          grants: new Set([name + ":insert", name + ":select"]),
        };
      await a.migrate({
        name,
        installation: "test",
        version: 1,
        scope: "user",
        columns: { id: { type: "text" } },
      });
      const schema = {
        name,
        installation: "test",
        version: 2,
        scope: "user",
        columns: {
          id: { type: "text" },
          flag: { type: "boolean", nullable: true },
        },
      } as const;
      await a.migrate(schema);
      const t = table<{ id: string; flag: boolean }>(name);
      await a.setQuota("test", 100, 80);
      for (const actor of ["u", "v"])
        await a.query(
          { ...p, actor },
          t.insert({ id: "same", flag: actor === "u" }),
        );
      // These records fit individually, but their default snapshot page exceeds the RPC frame.
      const large = "demo.large";
      await a.migrate({
        name: large,
        scope: "instance",
        version: 1,
        columns: { id: { type: "text" }, data: { type: "text" } },
      });
      const largeRows = table<{ id: string; data: string }>(large);
      p.grants.add(large + ":insert");
      for (let i = 0; i < 6; i++)
        await a.query(
          p,
          largeRows.insert({ id: String(i), data: "ä".repeat(100000) }),
        );
      const snapshot = async (db: typeof a) =>
        db.exclusive(async (io) => Array.fromAsync(io.snapshot(1)));
      const initial = await snapshot(a);
      expect(
        initial.filter((f) => f.kind === "row" && f.table === large),
      ).toHaveLength(6);
      for (const [src, dest] of [
        [a, b],
        [b, c],
      ] as const) {
        await src.exclusive(async (source) => {
          await expect(src.setQuota("test", 1, 1)).rejects.toThrow("quiesced");
          await dest.exclusive((out) => out.restore(source.snapshot()));
          await expect(
            dest.exclusive((out) => out.restore(source.snapshot())),
          ).rejects.toThrow("not empty");
        });
        expect(await snapshot(dest)).toEqual(initial);
        expect(await dest.usage("test")).toBe(await a.usage("test"));
        await dest.migrate(schema);
        expect(await dest.query(p, t.select())).toEqual([
          { id: "same", flag: true },
        ]);
      }
      expect(await snapshot(a)).toEqual(initial);
    } finally {
      for (const close of peers) await close();
      pg.stop();
      rmSync(root, { recursive: true, force: true });
    }
  },
  20000,
);
import { writeFileSync } from "node:fs";
test.skipIf(!process.env.BAY_PG_BIN)(
  "fresh development API boots with protected PostgreSQL configuration",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "bay-pg-api-")),
      pg = await temporaryPostgres(process.env.BAY_PG_BIN!);
    try {
      writeFileSync(join(root, "postgres.url"), await pg.database(), {
        mode: 0o600,
      });
      const ready = join(root, "ready");
      const child = Bun.spawn([process.execPath, "packages/core/dev.ts"], {
        env: { BAY_DATA: root, BAY_PORT: "0", BAY_READY: ready },
        stdout: "ignore",
        stderr: "ignore",
      });
      try {
        const end = Date.now() + 10000;
        while (
          !(await Bun.file(ready).exists()) &&
          child.exitCode === null &&
          Date.now() < end
        )
          await Bun.sleep(20);
        expect(await Bun.file(ready).exists()).toBe(true);
        expect(await Bun.file(join(root, "bay.sqlite")).exists()).toBe(false);
      } finally {
        child.kill();
        await child.exited;
      }
    } finally {
      pg.stop();
      rmSync(root, { recursive: true, force: true });
    }
  },
  20000,
);
