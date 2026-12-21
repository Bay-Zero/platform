import { test, expect } from "bun:test";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, rmSync } from "node:fs";
import { router, bootstrap } from "@bay-zero/core";
import { scheduler, type Work } from "../packages/core/scheduler";
import { headroom } from "../packages/core/capacity";
test("opportunistic work needs continuous host and target headroom", async () => {
  let time = 0,
    memory = 0.1,
    available = true;
  const check = headroom(
    async () => {
      if (!available) throw Error();
      return {
        time,
        cpu: time,
        idle: time * 0.9,
        usage: time * 0.1,
        memory: 10,
        hostMemory: memory,
      };
    },
    0.7,
    30,
  );
  expect(await check("x")).toBe(false);
  time += 30;
  expect(await check("x")).toBe(true);
  memory = 0.71;
  time++;
  expect(await check("x")).toBe(false);
  memory = 0.1;
  time++;
  expect(await check("x")).toBe(false);
  available = false;
  expect(await check("x")).toBe(false);
});
test("durable jobs reauthorize, coalesce, cancel and preserve unknown outcomes", async () => {
  const root = mkdtempSync(join(tmpdir(), "bay-job-")),
    r = router();
  const db = await bootstrap(r, join(root, "db"));
  const ctx = { origin: "app", user: "alice" },
    req = { method: "test.v1.work", args: { n: 1 } };
  let now = 1000,
    decision: "ready" | "pause" | "revoke" = "pause";
  const seen: string[] = [];
  const work: Work = {
    async check() {
      return decision;
    },
    async run(j) {
      seen.push(j.id);
      if (j.args.fail) throw Error("lost reply");
    },
  };
  const start = () =>
    scheduler(db.db, work, { parallel: 1, pollMs: 60000 }, () => now);
  let s = await start();
  try {
    const low = await s.add(ctx, "t", req),
      high = await s.add(ctx, "t", { ...req, priority: 5, everyMs: 10 });
    await expect(
      s.inspect(low.id, { ...ctx, user: "bob" }, true),
    ).rejects.toThrow();
    await s.close();
    s = await start();
    await s.tick();
    expect((await s.inspect(high.id, ctx)).state).toBe("paused");
    expect(seen).toEqual([]);
    now += 60001;
    decision = "ready";
    await s.tick();
    await s.drain();
    expect(seen[0]).toBe(high.id);
    expect((await s.get(high.id)).due).toBe(61010);
    expect((await s.inspect(high.id, ctx, true)).state).toBe("cancelled");
    await s.tick();
    await s.drain();
    expect((await s.get(low.id)).state).toBe("complete");
    const revoked = await s.add(ctx, "t", req);
    decision = "revoke";
    await s.tick();
    expect((await s.get(revoked.id)).state).toBe("revoked");
    decision = "ready";
    const lost = await s.add(ctx, "t", { ...req, args: { fail: true } });
    await s.tick();
    await s.drain();
    now += 90000;
    await s.tick();
    expect((await s.get(lost.id)).state).toBe("unknown");
    expect(seen.filter((x) => x === lost.id)).toHaveLength(1);
    const hold = Promise.withResolvers<void>();
    work.run = async () => hold.promise;
    const stale = await s.add(ctx, "t", req);
    await s.tick();
    const replacement = await start();
    try {
      now += 61000;
      await replacement.tick();
      expect((await replacement.get(stale.id)).state).toBe("unknown");
    } finally {
      hold.resolve();
      await replacement.close();
    }
    await s.drain();
    expect((await s.get(stale.id)).state).toBe("unknown");
  } finally {
    await s.close();
    await db.close();
    await r.stop();
    rmSync(root, { recursive: true, force: true });
  }
});
import { jobService } from "../packages/core/jobs";
import { connect, jobHandler } from "@bay-zero/sdk";
import { record, type JobsApi } from "@bay-zero/contracts";
import type { Installation } from "../packages/core/registry";
test("jobs use fresh delegated calls after logout and recheck installation grants", async () => {
  const root = mkdtempSync(join(tmpdir(), "bay-job-")),
    r = router();
  const db = await bootstrap(r, join(root, "db"));
  const method = "sample.v1.process",
    inspect = "sample.v1.inspect",
    enqueue = "bay.jobs.v1.enqueue";
  const grants = [
    enqueue,
    method,
    inspect,
    "bay.jobs.v1.status",
    "bay.jobs.v1.cancel",
  ];
  const item: Installation = {
    id: "target",
    scope: "instance",
    revision: "abc",
    active: true,
    grants: [inspect],
    manifest: {
      schema: 1,
      id: "sample",
      kind: "service",
      version: "1.0.0",
      permissions: [inspect],
      capabilities: [method],
      jobs: [method],
      dependencies: {},
      start: ["bun"],
    },
  };
  const source = {
    ...item,
    id: "origin",
    grants,
    manifest: { ...item.manifest, capabilities: [], jobs: [] },
  };
  const svc = await jobService(
    r,
    db.db,
    {
      list: async () => [item, source],
      active: async (u) => u === "alice",
      jobGrants: async () => undefined,
    },
    { pollMs: 60000 },
  );
  const seen: unknown[] = [];
  r.embed(inspect, async (_, ctx) => [ctx.user, ctx.origin]);
  const target = connect(
    r.url,
    r.issue({
      name: item.id,
      kind: "service",
      grants: new Set([inspect]),
      provides: new Set([method]),
    }),
    {
      [method]: jobHandler(record, async () => {
        seen.push(await target.call(inspect, {}));
      }),
    },
  );
  const token = r.issue({
    name: source.id,
    kind: "app",
    user: "alice",
    grants: new Set(grants),
    provides: new Set(),
  });
  const app = connect<JobsApi>(r.url, token);
  try {
    while (!target.ready || !app.ready) await Bun.sleep(5);
    const req = { method, args: {} };
    await expect(app.call(enqueue, { ...req, retry: true })).rejects.toThrow();
    const first = await app.call(enqueue, req);
    const second = await app.call(enqueue, { ...req, priority: -1 });
    await svc.queue.inspect(
      second.id,
      { origin: "origin", user: "alice" },
      true,
    );
    const third = await app.call(enqueue, { ...req, at: Date.now() + 150 });
    r.revoke(token);
    await svc.queue.tick();
    await svc.queue.drain();
    expect((await svc.queue.get(first.id)).state).toBe("complete");
    expect(seen).toEqual([["alice", "origin"]]);
    source.grants = [];
    await Bun.sleep(160);
    await svc.queue.tick();
    expect((await svc.queue.get(third.id)).state).toBe("revoked");
    expect(seen).toHaveLength(1);
  } finally {
    app.close();
    target.close();
    await svc.close();
    await db.close();
    await r.stop();
    rmSync(root, { recursive: true, force: true });
  }
});
test("bounded retry preserves the deduplication key across attempts and restart", async () => {
  const root = mkdtempSync(join(tmpdir(), "bay-retry-")),
    r = router();
  const db = await bootstrap(r, join(root, "db"));
  const attempts: string[] = [],
    keys: string[] = [];
  let now = 0;
  const start = () =>
    scheduler(
      db.db,
      {
        async check() {
          return "ready";
        },
        async run(j) {
          attempts.push(j.attempt!);
          keys.push(j.key);
          throw Error("uncertain");
        },
      },
      { pollMs: 60000 },
      () => now,
    );
  let s = await start();
  try {
    const { id } = await s.add({ origin: "sender" }, "target", {
      method: "demo.v1.run",
      args: {},
      retry: true,
    });
    await s.tick();
    await s.drain();
    expect((await s.get(id)).due).toBe(1000);
    await s.close();
    s = await start();
    now = 999;
    await s.tick();
    expect(attempts).toHaveLength(1);
    now = 1000;
    await s.tick();
    await s.drain();
    expect((await s.get(id)).due).toBe(3000);
    now = 3000;
    await s.tick();
    await s.drain();
    expect((await s.get(id)).state).toBe("unknown");
    expect(new Set(keys).size).toBe(1);
    expect(new Set(attempts).size).toBe(3);
  } finally {
    await s.close();
    await db.close();
    await r.stop();
    rmSync(root, { recursive: true, force: true });
  }
});
import { holdRestored, reviewQueue } from "../packages/core/recovery/hold";
import { auditService } from "../packages/core/audit";
import { table } from "@bay-zero/sdk";
test("restore clears credentials and holds work until an audited Admin decision", async () => {
  const root = mkdtempSync(join(tmpdir(), "bay-hold-")),
    r = router();
  const db = await bootstrap(r, join(root, "db"));
  const audit = await auditService(r, db.db);
  let count = 0;
  const queue = await scheduler(
    db.db,
    {
      async check() {
        return "ready";
      },
      async run() {
        count++;
      },
    },
    { pollMs: 60000 },
  );
  try {
    const tables = [
      "auth.sessions",
      "auth.devices",
      "core.external",
      "core.endpoints",
      "auth.recovery",
    ];
    const p = {
      connection: "fixture",
      actor: "test",
      delegation: "",
      shared: new Set<string>(),
      grants: new Set(tables.flatMap((n) => [n + ":select", n + ":insert"])),
    };
    for (const name of tables) {
      await db.db.migrate({
        name,
        version: 1,
        scope: "instance",
        columns: { id: { type: "text" }, data: { type: "json" } },
      });
      await db.db.query(
        p,
        table<{ id: string; data: string }>(name).insert({
          id: "app.test",
          data: "{}",
        }),
      );
    }
    const { id } = await queue.add({ origin: "sender" }, "target", {
      method: "demo.v1.run",
      args: {},
    });
    await holdRestored(db.db);
    for (const name of tables)
      expect(
        await db.db.query(p, table<{ id: string }>(name).select()),
      ).toHaveLength(0);
    await queue.tick();
    expect(count).toBe(0);
    const review = reviewQueue(db.db),
      actor = { role: "Admin", id: "a" };
    expect(await review("list", {}, actor)).toMatchObject({
      held: [{ id, state: "held" }],
    });
    await expect(
      review("resume", { id }, { role: "User", id: "b" }),
    ).rejects.toThrow();
    await review("resume", { id }, actor);
    await queue.tick();
    await queue.drain();
    expect(count).toBe(1);
    await expect(review("resume", { id }, actor)).rejects.toThrow();
  } finally {
    await queue.close();
    audit.close();
    await db.close();
    await r.stop();
    rmSync(root, { recursive: true, force: true });
  }
});
