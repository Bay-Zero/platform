import { test, expect } from "bun:test";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, rmSync } from "node:fs";
import { bootstrap, router } from "@bay-zero/core";
import { auditService } from "../packages/core/audit";
import { telemetry } from "../packages/core/telemetry";
import { connect } from "@bay-zero/sdk";
import type {
  AuditApi,
  ObservabilityApi,
  AuditRecord,
} from "@bay-zero/contracts";
const write = "bay.audit.v1.record",
  query = "bay.audit.v1.query",
  submit = "bay.operations.v1.submit";
test("audit scope, reporter, retention, redaction and storage failure", async () => {
  const root = mkdtempSync(join(tmpdir(), "bay-ops-")),
    r = router();
  const { db, close } = await bootstrap(r, join(root, "db"));
  let fault = false,
    now = 100;
  const audit = await auditService(
    r,
    {
      ...db,
      async query(...args) {
        if (fault && args[1].action === "insert") throw Error("unavailable");
        return db.query(...args);
      },
    },
    { optionalMs: 10 },
    () => now,
  );
  const clients: { close(): void }[] = [];
  function client(
    name: string,
    user?: string,
    external = false,
    grants = [query, write],
  ) {
    const c = connect<AuditApi>(
      r.url,
      r.issue({
        name,
        kind: "app",
        namespace: "demo",
        version: "2.0.0",
        external,
        ...(user && { user }),
        provides: new Set(),
        grants: new Set(grants),
      }),
    );
    clients.push(c);
    return c;
  }
  const a = client("first", "a"),
    b = client("first", "b"),
    all = client("first"),
    other = client("other", "a"),
    ext = client("external.test", "a", true),
    none = client("first", "a", false, []);
  const admin = { id: "admin", role: "Admin" },
    input = {
      action: "demo.open",
      outcome: "success" as const,
      target: "other",
      attributes: { token: "private", count: 2 },
    };
  try {
    while (![a, b, all, other, ext, none].every((c) => c.ready))
      await Bun.sleep(5);
    await audit.admin(
      "policy",
      {
        source: "first",
        action: "demo.open",
        attributes: { count: "number" },
        enabled: true,
        retentionMs: 10,
      },
      admin,
    );
    await audit.failure("auth.login", "denial", "a");
    await a.call(write, input);
    await b.call(write, input);
    await other.call(write, input);
    await expect(
      a.call(write, { ...input, ...{ actor: "b" } }),
    ).rejects.toThrow();
    const records = (await a.call(query, {})).records;
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      actor: "a",
      source: "first",
      version: "2.0.0",
      attributes: { count: 2 },
    });
    expect(JSON.stringify(records)).not.toContain("private");
    for (const filter of [
      { source: "core" },
      { actor: "b" },
      { source: "other" },
    ])
      expect((await a.call(query, filter)).records).toHaveLength(0);
    const page = await all.call(query, { limit: 1 });
    expect(
      (await all.call(query, { after: page.after! })).records,
    ).toHaveLength(1);
    expect((await other.call(query, { target: "other" })).records).toHaveLength(
      1,
    );
    await expect(ext.call(query, {})).rejects.toThrow();
    await expect(none.call(query, {})).rejects.toThrow();
    await expect(
      audit.admin("export", {}, { ...admin, role: "User" }),
    ).rejects.toThrow();
    const exported = String(
      await audit.admin("export", { source: "core" }, admin),
    );
    expect(exported).toContain("auth.login");
    await expect(
      audit.admin("delete", { id: records[0]!.id }, admin),
    ).rejects.toThrow();
    fault = true;
    await expect(a.call(write, input)).rejects.toThrow();
    fault = false;
    now += 11;
    await audit.sweep();
    expect((await all.call(query, {})).records).toHaveLength(0);
    const core = (await audit.admin("query", { source: "core" }, admin)) as {
      records: AuditRecord[];
    };
    expect(core.records.map((x) => x.action)).toContain("audit.retention");
  } finally {
    for (const c of clients) c.close();
    audit.close();
    await close();
    await r.stop();
    rmSync(root, { recursive: true, force: true });
  }
});
test("bounded telemetry, live stream, protected fields and eviction", async () => {
  const root = mkdtempSync(join(tmpdir(), "bay-ops-")),
    r = router();
  const { db, close } = await bootstrap(r, join(root, "db"));
  let now = 100;
  const t = await telemetry(
    r,
    db,
    { sample: 0, queue: 2, retentionMs: 10, subscribers: 1 },
    () => now,
  );
  const client = connect<ObservabilityApi>(
    r.url,
    r.issue({
      name: "app",
      namespace: "demo",
      provides: new Set(),
      grants: new Set([submit]),
    }),
  );
  const abort = new AbortController();
  try {
    while (!client.ready) await Bun.sleep(5);
    const stream = t.stream(abort.signal).getReader();
    expect(() => t.stream(abort.signal)).toThrow();
    const value = { kind: "counter" as const, name: "demo.requests", value: 1 };
    await expect(
      client.call(submit, { ...value, name: "demo.password" }),
    ).rejects.toThrow();
    await expect(
      client.call(submit, { ...value, ...{ actor: "spoof" } }),
    ).rejects.toThrow();
    for (let n = 0; n < 3; n++) await client.call(submit, value);
    expect(t.stats().dropped).toBe(1);
    expect(new TextDecoder().decode((await stream.read()).value)).toContain(
      "demo.requests",
    );
    abort.abort();
    await t.flush();
    const { events } = await t.query({ source: "app" });
    expect(events).toHaveLength(2);
    expect(events[0]?.traceparent).toMatch(/^00-[a-f0-9]{32}-[a-f0-9]{16}-00$/);
    now += 11;
    await t.flush();
    expect(t.stats().bytes).toBe(0);
  } finally {
    client.close();
    abort.abort();
    await t.close();
    await close();
    await r.stop();
    rmSync(root, { recursive: true, force: true });
  }
});
import { componentStorage } from "../packages/core/component-storage";
import { table } from "@bay-zero/sdk";
import type { StorageApi } from "@bay-zero/contracts";
test("delegated audit queries stay user scoped and component deletion is audited atomically", async () => {
  const root = mkdtempSync(join(tmpdir(), "bay-nested-")),
    r = router();
  const { db, close } = await bootstrap(r, join(root, "db"));
  const audit = await auditService(r, db);
  componentStorage(r, db);
  const id = crypto.randomUUID(),
    action = "demo.v1.history",
    send = "demo.v1.report";
  const service = connect<AuditApi>(
    r.url,
    r.issue({
      name: id,
      namespace: "demo",
      kind: "service",
      grants: new Set([query, write]),
      provides: new Set([action, send]),
    }),
    {
      [action]: async (): Promise<unknown> => service.call(query, {}),
      [send]: async (): Promise<unknown> =>
        service.call(write, { action: "demo.view", outcome: "success" }),
    },
    {},
    { [action]: () => true },
  );
  const app = (user: string, external = false) =>
    connect(
      r.url,
      r.issue({
        name: external ? "external.demo" : "app",
        external,
        kind: "app",
        user,
        provides: new Set(),
        grants: new Set([query, write, action, send]),
      }),
    );
  const a = app("a"),
    b = app("b"),
    external = app("a", true);
  const client = connect<StorageApi>(
    r.url,
    r.issue({
      name: id,
      kind: "service",
      grants: new Set(
        ["migrate", "query", "begin", "rollback"].map(
          (m) => "bay.storage.v1." + m,
        ),
      ),
      provides: new Set(),
    }),
  );
  try {
    while (![service, a, b, external, client].every((c) => c.ready))
      await Bun.sleep(5);
    await a.call(send, {});
    expect(await b.call(action, {})).toEqual({ records: [] });
    expect(await a.call(action, {})).toMatchObject({
      records: [{ actor: "a", source: id, parent: expect.any(String) }],
    });
    await expect(external.call(action, {})).rejects.toThrow();
    const name = "i" + id.replaceAll("-", "") + ".items",
      items = table<{ id: string }>(name);
    await client.call("bay.storage.v1.migrate", {
      schema: {
        name,
        version: 1,
        scope: "instance",
        columns: { id: { type: "text" } },
      },
    });
    const run = "bay.storage.v1.query";
    await client.call(run, { query: items.insert({ id: "x" }) });
    const handle = await client.call("bay.storage.v1.begin", {});
    const del = items.delete(items.eq("id", "x"));
    await client.call(run, { query: del, handle });
    await client.call("bay.storage.v1.rollback", { handle });
    const history = () =>
      audit.admin(
        "query",
        { action: "storage.delete" },
        { id: "admin", role: "Admin" },
      );
    expect(await history()).toEqual({ records: [] });
    await client.call(run, { query: del });
    expect(await history()).toMatchObject({
      records: [{ target: name, scope: id }],
    });
  } finally {
    for (const c of [service, a, b, external, client]) c.close();
    audit.close();
    await close();
    await r.stop();
    rmSync(root, { recursive: true, force: true });
  }
});
