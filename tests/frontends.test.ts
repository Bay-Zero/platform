import { test, expect } from "bun:test";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { router, bootstrap, type Installation } from "@bay-zero/core";
import { frontends } from "../packages/core/frontends";
import { connect } from "@bay-zero/sdk";
import { parseManifest, record } from "@bay-zero/contracts";
test("frontend approval binds content, target, validated method and acting user", async () => {
  const root = mkdtempSync(join(tmpdir(), "bay-frame-")),
    r = router();
  const db = await bootstrap(r, join(root, "db"));
  const id = crypto.randomUUID(),
    path = join(root, "deployments", "apps", id);
  mkdirSync(path, { recursive: true });
  const file = join(path, "index.html");
  await Bun.write(file, "<p>App</p>");
  const method = "demo.v1.inspect",
    privateMethod = "demo.v1.private",
    who = "test.v1.who";
  const app: Installation = {
    id,
    revision: "one",
    active: true,
    scope: "instance",
    grants: [who],
    manifest: {
      id: "demo",
      kind: "app",
      version: "1.0.0",
      schema: 1,
      permissions: [who],
      capabilities: [method, privateMethod],
      frontend: "index.html",
      frontendMethods: [method],
      start: ["bun", "server.ts"],
      dependencies: {},
    },
  };
  const admin = { role: "Admin", id: "a" },
    user = { role: "User", id: "b" };
  let block = false;
  const started = Promise.withResolvers<void>(),
    cancelled = Promise.withResolvers<void>();
  r.embed(who, async (_, ctx) => {
    if (block) {
      ctx.signal.addEventListener("abort", () => cancelled.resolve(), {
        once: true,
      });
      started.resolve();
      await cancelled.promise;
    }
    return [ctx.user, ctx.origin];
  });
  const target = connect(
    r.url,
    r.issue({
      name: id,
      kind: "app",
      provides: new Set(app.manifest.capabilities),
      grants: new Set([who]),
    }),
    {
      [method]: async (): Promise<unknown> => target.call(who, {}),
      [privateMethod]: async () => true,
    },
    {},
    { [method]: (v) => record(v) && v.valid === true },
  );
  try {
    await db.db.migrate({
      name: "audit.records",
      version: 1,
      scope: "instance",
      columns: { id: { type: "text" }, data: { type: "json" } },
    });
    const ws = await frontends(root, r, db.db, {
      installations: async () => [app],
      installation: async (key) => (key === id ? app : undefined),
    });
    while (!target.ready) await Bun.sleep(5);
    expect(() =>
      parseManifest(
        JSON.stringify({ ...app.manifest, frontendMethods: [who] }),
      ),
    ).toThrow();
    expect(await ws.list()).toEqual([]);
    const { digest } = (await ws.review("review", { id }, admin)) as {
      digest: string;
    };
    await expect(ws.review("approve", { id, digest }, user)).rejects.toThrow();
    await expect(
      ws.review("approve", { id, digest: "bad" }, admin),
    ).rejects.toThrow();
    await ws.review("approve", { id, digest }, admin);
    const headers = (await ws.frame(id, digest)).headers;
    expect(headers.get("content-security-policy")).toContain(
      "sandbox allow-scripts;",
    );
    expect(headers.get("content-security-policy")).not.toContain(
      "allow-same-origin",
    );
    const call = (m = method, valid = true) =>
      ws.call(
        { id, digest, method: m, input: { valid, user: "forged" } },
        user.id,
        AbortSignal.timeout(2000),
      );
    expect(await call()).toEqual([user.id, id]);
    await expect(call(privateMethod)).rejects.toThrow();
    await expect(call(method, false)).rejects.toThrow();
    app.active = false;
    await expect(call()).rejects.toThrow();
    app.active = true;
    await Bun.write(file, "changed");
    await expect(call()).rejects.toThrow();
    await Bun.write(file, "<p>App</p>");
    block = true;
    const pending = call().then(
      () => false,
      () => true,
    );
    await started.promise;
    await ws.review("revoke", { id }, admin);
    expect(await pending).toBe(true);
    await cancelled.promise;
    await expect(call()).rejects.toThrow();
  } finally {
    target.close();
    await db.close();
    await r.stop();
    rmSync(root, { recursive: true, force: true });
  }
});
