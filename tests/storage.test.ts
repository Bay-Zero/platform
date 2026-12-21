import { test, afterEach, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bootstrap, router, storage, type Principal } from "@bay-zero/core";
import { table } from "@bay-zero/sdk";
import type { Schema } from "@bay-zero/contracts";
const schema: Schema = {
  name: "demo.items",
  scope: "user",
  version: 1,
  columns: { id: { type: "text" }, value: { type: "integer" } },
};
const items = table<{ id: string; value: number }>(schema.name);
function principal(actor: string): Principal {
  return {
    connection: crypto.randomUUID(),
    actor,
    delegation: "",
    shared: new Set(),
    grants: new Set(
      ["insert", "update", "select", "delete"].map(
        (k) => schema.name + ":" + k,
      ),
    ),
  };
}
const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const fn of cleanup.reverse()) await fn();
  cleanup.length = 0;
});
async function setup(options: Parameters<typeof bootstrap>[2] = {}) {
  const dir = mkdtempSync(join(tmpdir(), "bay-"));
  cleanup.push(() => rmSync(dir, { recursive: true }));
  async function open() {
    const r = router();
    cleanup.push(() => r.stop());
    const b = await bootstrap(r, join(dir, "test.db"), options);
    cleanup.push(b.close);
    await b.db.migrate(schema);
    return b;
  }
  return { ...(await open()), open, a: principal("a"), b: principal("b") };
}
test("restart, idempotent and additive migrations", async () => {
  const { db, a, close, open } = await setup();
  await db.query(a, items.insert({ id: "x", value: 1 }));
  await close();
  const next = await open();
  const v2: Schema = {
    ...schema,
    version: 2,
    columns: { ...schema.columns, note: { type: "text", nullable: true } },
  };
  await next.db.migrate(v2);
  await next.db.migrate(v2);
  await expect(next.db.migrate({ ...schema, version: 3 })).rejects.toThrow();
  expect(await next.db.query(a, items.select())).toEqual([
    { id: "x", value: 1, note: null },
  ]);
});
test("scoped joins and writes, cross namespace denial", async () => {
  const { db, a, b } = await setup();
  const other = "external.data";
  await db.migrate({ ...schema, name: other });
  for (const p of [a, b]) {
    p.grants.add(other + ":insert");
    await db.query(p, items.insert({ id: "x", value: p === a ? 1 : 2 }));
    await db.query(p, {
      ...items.insert({ id: "x", value: p === a ? 10 : 20 }),
      table: other,
    });
  }
  const q = {
    ...items.select(),
    join: { table: other, left: "id", right: "id", kind: "left" as const },
  };
  await expect(db.query(a, q)).rejects.toThrow("denied");
  a.grants.add(other + ":select");
  expect(await db.query(a, q)).toEqual([
    { id: "x", value: 1, "joined.id": "x", "joined.value": 10 },
  ]);
  await db.query(a, items.update(items.eq("id", "x"), { value: 3 }));
  await db.query(a, items.delete(items.eq("value", 3)));
  expect(await db.query(a, items.select())).toEqual([]);
  expect(await db.query(b, items.select())).toEqual([{ id: "x", value: 2 }]);
});
test("parallel handles, ownership, rollback and revocation", async () => {
  const { db, a, b } = await setup({ capacity: 3, perConnection: 2 });
  const [x, y] = await Promise.all([db.begin(a), db.begin(a)]);
  await expect(db.begin(a)).rejects.toThrow("capacity");
  await db.begin(b);
  await expect(db.begin(b)).rejects.toThrow("capacity");
  await db.query(a, items.insert({ id: "x", value: 1 }), x);
  expect(await db.query(a, items.select(), y)).toEqual([]);
  await expect(
    db.query({ ...a, connection: b.connection }, items.select(), x),
  ).rejects.toThrow("invalid handle");
  await expect(db.finish({ ...a, actor: b.actor }, x, true)).rejects.toThrow(
    "invalid handle",
  );
  a.grants.delete("demo.items:insert");
  await expect(db.finish(a, x, true)).rejects.toThrow("denied");
  await db.finish(a, x, false);
  await db.disconnect(a.connection);
  expect(await db.query(a, items.select())).toEqual([]);
});
test("idle expiry releases writer", async () => {
  const { db, a } = await setup({ idleMs: 40 });
  const h = await db.begin(a);
  await db.query(a, items.insert({ id: "x", value: 1 }), h);
  await Bun.sleep(85);
  await expect(db.finish(a, h, true)).rejects.toThrow();
  expect(await db.query(a, items.select())).toEqual([]);
});
test("commit response loss is never retried", async () => {
  let count = 0;
  const db = storage({
    call: async () => {
      if (++count === 2) throw Error();
      return { ok: true, rows: [] } as never;
    },
  });
  const a = principal("a");
  await expect(db.finish(a, await db.begin(a), true)).rejects.toThrow(
    "unknown commit outcome",
  );
  expect(count).toBe(2);
});
import { registry, startupOrder, type Installation } from "@bay-zero/core";
test("persistent registry, grants, dependency resolution", async () => {
  const { db, close, open } = await setup();
  const reg = await registry(db);
  function service(
    id: string,
    dependencies: Record<string, string>,
  ): Installation {
    return {
      id,
      scope: "instance",
      revision: "abc",
      active: true,
      grants: ["read"],
      manifest: {
        id,
        version: "1.0.0",
        schema: 1,
        kind: "service",
        permissions: ["read"],
        capabilities: [id],
        dependencies,
        start: ["bun", "run.ts"],
      },
    };
  }
  const a = service("a", { b: "^1" }),
    b = service("b", {});
  await reg.save(a);
  await reg.save(b);
  expect(await reg.get("a")).toEqual(a);
  expect(await reg.get("unknown")).toBeUndefined();
  const lists = await Promise.all(Array.from({ length: 8 }, () => reg.list()));
  expect(lists.every((rows) => rows.length === 2)).toBe(true);
  await close();
  const next = await registry((await open()).db);
  expect(startupOrder(await next.list())).toEqual([b, a]);
  expect(() => startupOrder([a])).toThrow("missing");
  expect(() => startupOrder([a, service("b", { a: "*" })])).toThrow("cycle");
  expect(() => startupOrder([service("a", { b: "^2" }), b])).toThrow(
    "incompatible",
  );
});
test("competing writers report conflict and successful commit persists", async () => {
  const { db, a } = await setup();
  const [x, y] = await Promise.all([db.begin(a), db.begin(a)]);
  await db.query(a, items.insert({ id: "a", value: 1 }), x);
  await expect(
    db.query(a, items.insert({ id: "b", value: 2 }), y),
  ).rejects.toThrow("conflict");
  await db.finish(a, x, true);
  expect(await db.query(a, items.select())).toEqual([{ id: "a", value: 1 }]);
});
import { engine } from "../packages/sqlite/engine";
import { connect } from "@bay-zero/sdk";
import { execute, type Command, type DatabaseApi } from "@bay-zero/contracts";
test("losing a real Provider socket after SQLite commit reports uncertainty", async () => {
  const r = router();
  cleanup.push(() => r.stop());
  const dir = mkdtempSync(join(tmpdir(), "bay-wire-"));
  cleanup.push(() => rmSync(dir, { recursive: true }));
  const e = engine(join(dir, "test.db"), 2);
  cleanup.push(() => e.close());
  const provider = connect(
    r.url,
    r.issue({
      name: "sqlite",
      grants: new Set(),
      provides: new Set([execute]),
    }),
    {
      [execute]: async (params) => {
        const command = (params as { command: Command }).command;
        const reply = e.run(command);
        if (command.op === "commit") r.disconnect("sqlite");
        return reply;
      },
    },
  );
  const client = connect<DatabaseApi>(
    r.url,
    r.issue({
      name: "storage",
      grants: new Set([execute]),
      provides: new Set(),
    }),
  );
  cleanup.push(() => {
    provider.close();
    client.close();
  });
  const wait = async () => {
    const end = performance.now() + 2000;
    while (!provider.ready || !client.ready || !r.has(execute)) {
      if (performance.now() > end) throw Error("timeout");
      await Bun.sleep(5);
    }
  };
  await wait();
  const db = storage(client),
    p = principal("a");
  await db.migrate(schema);
  const h = await db.begin(p);
  await db.query(p, items.insert({ id: "x", value: 42 }), h);
  await expect(db.finish(p, h, true)).rejects.toThrow("unknown commit outcome");
  await wait();
  expect(await db.query(p, items.select())).toEqual([{ id: "x", value: 42 }]);
});
import { exposeStorage } from "@bay-zero/core";
import type { StorageApi } from "@bay-zero/contracts";
test("Core binds handles to physical connections and rolls back on disconnect", async () => {
  const { db, a } = await setup();
  const r = router();
  cleanup.push(() => r.stop());
  const errors: unknown[] = [];
  exposeStorage(
    r,
    db,
    () => a,
    (e) => errors.push(e),
  );
  const key = r.issue({
    name: "same",
    grants: new Set(
      ["begin", "query", "commit"].map((k) => "bay.storage.v1." + k),
    ),
    provides: new Set(),
  });
  const first = connect<StorageApi>(r.url, key),
    second = connect<StorageApi>(r.url, key);
  cleanup.push(() => {
    first.close();
    second.close();
  });
  while (!first.ready || !second.ready) await Bun.sleep(5);
  const handle = await first.call("bay.storage.v1.begin", {});
  await first.call("bay.storage.v1.query", {
    query: items.insert({ id: "x", value: 1 }),
    handle,
  });
  await expect(
    second.call("bay.storage.v1.commit", { handle }),
  ).rejects.toThrow();
  first.close();
  while (r.connections > 1) await Bun.sleep(5);
  await second.call("bay.storage.v1.query", {
    query: items.insert({ id: "x", value: 2 }),
  });
  expect(await db.query(a, { ...items.select(), columns: ["value"] })).toEqual([
    { value: 2 },
  ]);
  expect(errors).toEqual([]);
});
