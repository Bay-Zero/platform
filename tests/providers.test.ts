import { test, expect } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { codes } from "@bay-zero/contracts";
import {
  router,
  bootstrap,
  configuration,
  registry,
  providerSettings,
} from "@bay-zero/core";
import { connect } from "@bay-zero/sdk";
const method = "mail.v1.send";
async function until(check: () => boolean) {
  const start = performance.now();
  while (!check()) {
    if (performance.now() - start > 2000) throw Error("timeout");
    await Bun.sleep(5);
  }
}
test("D13 persisted selection, authorized user overrides and no fallback", async () => {
  const root = mkdtempSync(join(tmpdir(), "bay-routing-"));
  const r = router(),
    { db, close } = await bootstrap(r, join(root, "db"));
  const clients: { close(): void }[] = [];
  try {
    const records = await registry(db);
    const ring = { current: "one", keys: new Map([["one", randomBytes(32)]]) };
    const config = await configuration(db, ring, { database: "sqlite" });
    const selection = providerSettings(config, records);
    r.configureProviders(selection.resolve, [method]);
    const hits: string[] = [];
    const release = Promise.withResolvers<void>();
    for (const id of ["a", "b", "service"]) {
      const kind = id === "service" ? "service" : "provider";
      const capabilities = kind === "provider" ? [method] : [],
        grants = kind === "provider" ? [] : [method];
      await records.save({
        id,
        scope: "instance",
        revision: "abc",
        active: true,
        grants,
        manifest: {
          kind,
          version: "1.0.0",
          schema: 1,
          id,
          start: ["bun", "run.ts"],
          dependencies: {},
          capabilities,
          permissions: grants,
        },
      });
      if (kind === "provider") {
        const client = connect(
          r.url,
          r.issue({
            name: id,
            kind,
            provides: new Set(capabilities),
            grants: new Set(),
          }),
          {
            [method]: async () => {
              hits.push(id);
              if (hits.length === 1) await release.promise;
              return id;
            },
          },
        );
        clients.push(client);
        await until(() => client.ready);
      }
    }
    function caller(user?: string) {
      const client = connect(
        r.url,
        r.issue({
          name: "service",
          kind: "service",
          grants: new Set([method]),
          provides: new Set(),
          ...(user && { user }),
        }),
      );
      clients.push(client);
      return client;
    }
    const c = caller(),
      u = caller("user");
    await until(() => c.ready && u.ready);
    const choice = { service: "service", method, provider: "a" },
      admin = { admin: true };
    await expect(c.call(method, {})).rejects.toMatchObject({
      code: codes.unavailable,
    });
    await expect(
      selection.select(admin, { ...choice, provider: "unknown" }),
    ).rejects.toThrow("denied");
    await selection.select(admin, choice, false);
    await expect(
      selection.select({ admin: false, user: "user" }, choice),
    ).rejects.toThrow("denied");
    const original = c.call(method, { provider: "b", user: "user" });
    await until(() => hits.length === 1);
    await selection.select(admin, { ...choice, provider: "b" }, true);
    expect(await c.call(method, {})).toBe("b");
    release.resolve();
    expect(await original).toBe("a");
    await selection.select({ admin: false, user: "user" }, choice);
    const restored = providerSettings(
      await configuration(db, ring, { database: "sqlite" }),
      records,
    );
    r.configureProviders(restored.resolve);
    expect(await u.call(method, {})).toBe("a");
    expect(await c.call(method, { user: "user", provider: "a" })).toBe("b");
    clients[1]!.close();
    await until(() => !r.ready("b", method));
    await expect(c.call(method, {})).rejects.toMatchObject({
      code: codes.unavailable,
    });
    expect(hits).toEqual(["a", "b", "a", "b"]);
    expect(() => r.embed(method, async () => null)).toThrow();
  } finally {
    for (const c of clients) c.close();
    await close();
    await r.stop();
    rmSync(root, { recursive: true });
  }
});
test("revocation and cancellation during configuration lookup prevent dispatch", async () => {
  const r = router();
  const grants = new Set([method]);
  const c = connect(
    r.url,
    r.issue({ name: "s", kind: "service", grants, provides: new Set() }),
  );
  let calls = 0;
  const p = connect(
    r.url,
    r.issue({
      name: "p",
      kind: "provider",
      grants: new Set(),
      provides: new Set([method]),
    }),
    { [method]: async () => ++calls },
  );
  try {
    await until(() => c.ready && p.ready);
    const lookup = Promise.withResolvers<string>();
    let count = 0;
    r.configureProviders(async () => {
      count++;
      return lookup.promise;
    });
    const slow = expect(
      c.call(method, {}, { timeoutMs: 40 }),
    ).rejects.toMatchObject({ code: codes.timeout });
    await slow;
    const next = expect(c.call(method, {})).rejects.toMatchObject({
      code: codes.denied,
    });
    await until(() => count === 2);
    grants.clear();
    lookup.resolve("p");
    await next;
    expect(calls).toBe(0);
  } finally {
    p.close();
    c.close();
    await r.stop();
  }
});
import { administration } from "@bay-zero/core";
import { mkdirSync, writeFileSync } from "node:fs";
test.skipIf(process.env.BAY_SYSTEMD !== "1")(
  "managed Service resolves configured Provider across administration restart",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "bay-managed-routing-"));
    const r = router(),
      { db, close } = await bootstrap(r, join(root, "db"));
    let admin = await administration(root, r, db);
    const actor = { role: "Admin", id: "owner" };
    const call = (path: string, body: Record<string, unknown>) =>
      admin.handle("/admin/" + path, body, actor);
    const serviceMethod = "test.v1.deliver";
    const client = connect(
      r.url,
      r.issue({
        name: "app",
        kind: "app",
        grants: new Set([serviceMethod]),
        provides: new Set(),
      }),
    );
    try {
      async function install(kind: "service" | "provider") {
        const directory = join(root, kind);
        mkdirSync(directory);
        const grants = kind === "service" ? [method] : [];
        const cap = kind === "service" ? serviceMethod : method;
        writeFileSync(
          join(directory, "bay.json"),
          JSON.stringify({
            id: kind,
            schema: 1,
            version: "1.0.0",
            kind,
            permissions: grants,
            capabilities: [cap],
            dependencies: kind === "service" ? { [method]: "^1" } : {},
            start: ["bun", "run.ts"],
          }),
        );
        writeFileSync(
          join(directory, "run.ts"),
          "import {connect} from " +
            JSON.stringify(join(import.meta.dir, "../packages/sdk/index.ts")) +
            "; const {url,token}=JSON.parse(await Bun.stdin.text()); const c=connect(url,token,{" +
            JSON.stringify(cap) +
            ":async()=>" +
            (kind === "service" ? 'c.call("mail.v1.send",{})' : '"delivered"') +
            "})",
        );
        const { id, revision } = (await call("stage", { directory })) as {
          id: string;
          revision: string;
        };
        await call("install", { id, revision, grants });
        return id;
      }
      const provider = await install("provider"),
        service = await install("service");
      await expect(
        admin.handle(
          "/admin/providers",
          { provider, service, method },
          { role: "User", id: "u" },
        ),
      ).rejects.toThrow("denied");
      await call("providers", { provider, service, method });
      for (const id of [provider, service]) await call("activate", { id });
      expect(await client.call(serviceMethod, {})).toBe("delivered");
      await admin.close();
      admin = await administration(root, r, db);
      await admin.reconcile();
      expect(await client.call(serviceMethod, {})).toBe("delivered");
      await call("deactivate", { id: provider });
      await expect(client.call(serviceMethod, {})).rejects.toThrow();
    } finally {
      client.close();
      await admin.close();
      await close();
      await r.stop();
      rmSync(root, { recursive: true });
    }
  },
);
import { componentStorage } from "../packages/core/component-storage";
import type { StorageApi } from "@bay-zero/contracts";
test("managed installation cannot evade its quota or claim another namespace", async () => {
  const root = mkdtempSync(join(tmpdir(), "bay-quota-"));
  const r = router(),
    { db, close } = await bootstrap(r, join(root, "db"));
  const name = crypto.randomUUID(),
    prefix = "i" + name.replaceAll("-", "");
  componentStorage(r, db);
  const client = connect<StorageApi>(
    r.url,
    r.issue({
      name,
      kind: "app",
      grants: new Set(["bay.storage.v1.migrate", "bay.storage.v1.query"]),
      provides: new Set(),
    }),
  );
  try {
    await until(() => client.ready);
    const schema = {
      name: prefix + ".items",
      version: 1,
      scope: "instance" as const,
      columns: { id: { type: "text" as const } },
      installation: "spoof",
    };
    await expect(
      client.call("bay.storage.v1.migrate", {
        schema: { ...schema, name: "other.items" },
      }),
    ).rejects.toThrow();
    await client.call("bay.storage.v1.migrate", { schema });
    await db.setQuota(name, 5, 5);
    const insert = (id: string) =>
      client.call("bay.storage.v1.query", {
        query: { table: schema.name, action: "insert", values: { id } },
      });
    await insert("a");
    await expect(insert("b")).rejects.toMatchObject({ code: codes.quota });
    expect(await db.usage(name)).toBe(5);
    expect(await db.usage("spoof")).toBe(0);
  } finally {
    client.close();
    await close();
    await r.stop();
    rmSync(root, { recursive: true });
  }
});
import { configChanged, configRead } from "@bay-zero/contracts";
test("configuration watch refreshes authorized values after changes and reconnect", async () => {
  const root = mkdtempSync(join(tmpdir(), "bay-watch-"));
  const r = router(),
    { db, close } = await bootstrap(r, join(root, "db"));
  const admin = await administration(root, r, db);
  const id = crypto.randomUUID(),
    actor = { role: "Admin", id: "a" };
  const reg = await registry(db);
  await reg.save({
    id,
    scope: "instance",
    revision: "abc",
    active: false,
    grants: [],
    manifest: {
      schema: 1,
      id: "demo",
      kind: "service",
      version: "1.0.0",
      permissions: [],
      capabilities: [],
      dependencies: {},
      start: ["bun", "run.ts"],
    },
  });
  const client = connect(
    r.url,
    r.issue({
      name: id,
      kind: "service",
      grants: new Set([configRead, configChanged]),
      provides: new Set(),
    }),
  );
  try {
    await admin.handle(
      "/admin/schema",
      {
        id,
        schema: {
          version: 1,
          fields: {
            value: { type: "number", default: 1 },
            token: { type: "string", secret: true },
          },
        },
      },
      actor,
    );
    await until(() => client.ready);
    const seen: unknown[] = [];
    const stop = await client.watchConfiguration((s) => seen.push(s.values));
    await admin.handle(
      "/admin/settings",
      { id, patch: { value: 2, token: "test" } },
      actor,
    );
    await until(() => seen.length === 2);
    r.disconnect(id);
    await until(() => !client.ready);
    await admin.handle("/admin/settings", { id, patch: { value: 3 } }, actor);
    await until(() => client.ready);
    stop();
    expect(seen).toEqual([{ value: 1 }, { value: 2 }, { value: 3 }]);
  } finally {
    client.close();
    await admin.close();
    await close();
    await r.stop();
    rmSync(root, { recursive: true });
  }
});
