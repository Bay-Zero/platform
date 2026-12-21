import { test, expect } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  router,
  bootstrap,
  configuration,
  hostBudget,
  launch,
  runtimeDefaults,
} from "@bay-zero/core";
test("config persistence, overrides, validation, redaction and key rotation", async () => {
  const root = mkdtempSync(join(tmpdir(), "bay-settings-"));
  const r = router();
  const { db, close } = await bootstrap(r, join(root, "db"));
  try {
    const ring = { current: "one", keys: new Map([["one", randomBytes(32)]]) };
    const config = await configuration(db, ring, { database: "sqlite" });
    await config.register("mail", {
      version: 1,
      fields: {
        enabled: { type: "boolean", default: false },
        token: {
          type: "string",
          secret: true,
          required: true,
          when: { field: "enabled", equals: true },
        },
        sender: { type: "string", user: true, default: "default" },
      },
    });
    let changes = 0;
    config.subscribe(() => changes++);
    const admin = { admin: true };
    await expect(
      config.write("mail", admin, { token: "test" }),
    ).rejects.toThrow("inactive");
    await config.write("mail", admin, { enabled: true });
    expect((await config.read("mail")).missing).toEqual(["token"]);
    const user = { admin: false, user: "user" };
    await expect(config.write("mail", user, { sender: "own" })).rejects.toThrow(
      "denied",
    );
    await config.write("mail", admin, { token: "test", sender: "instance" }, [
      "sender",
    ]);
    await config.write("mail", user, { sender: "own" });
    expect(changes).toBe(3);
    expect((await config.read("mail", "user")).values).toEqual({
      sender: "own",
      enabled: true,
    });
    ring.keys.set("two", randomBytes(32));
    ring.current = "two";
    await config.rotate("mail");
    ring.keys.delete("one");
    const next = await configuration(db, ring, { database: "sqlite" });
    expect(
      (await next.read("mail", undefined, new Set(["mail.token"]))).values
        .token,
    ).toBe("test");
  } finally {
    await close();
    await r.stop();
    rmSync(root, { recursive: true });
  }
});
test("reserve aggregate headroom", () => {
  const host = hostBudget(0.4, { cpu: 2, memory: 1024 ** 3 });
  const release = host.reserve("a", runtimeDefaults);
  expect(() => host.reserve("b", runtimeDefaults)).toThrow("cpu");
  release();
  host.reserve("b", runtimeDefaults);
});
test.skipIf(process.env.BAY_SYSTEMD !== "1")(
  "real cgroup tree and descriptor limits",
  async () => {
    const child = launch(
      crypto.randomUUID(),
      process.cwd(),
      [
        "/bin/sh",
        "-c",
        'dir=/sys/fs/cgroup$(cut -d: -f3 /proc/self/cgroup); cat "$dir/cpu.max" "$dir/memory.max" "$dir/pids.max"; ulimit -n; /bin/sh -c "cat /proc/self/cgroup"',
      ],
      { ...runtimeDefaults, cpu: 0.5 },
    );
    child.stdin.end();
    const result = await new Response(child.stdout).text();
    expect(await child.exited).toBe(0);
    expect(result.split("\n").slice(0, 4)).toEqual([
      "50000 100000",
      "268435456",
      "64",
      "1024",
    ]);
    expect(result).toContain("bay-zero-");
  },
);
import { staging } from "@bay-zero/core";
import { mkdirSync, writeFileSync, existsSync } from "node:fs";
test.skipIf(process.env.BAY_SYSTEMD !== "1")(
  "local and pinned Git builds require exact approval",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "bay-stage-"));
    try {
      const source = join(root, "src"),
        marker = join(root, "built");
      mkdirSync(source);
      writeFileSync(
        join(source, "bay.json"),
        JSON.stringify({
          id: "test",
          schema: 1,
          version: "1.0.0",
          kind: "app",
          permissions: ["read"],
          capabilities: [],
          dependencies: {},
          build: ["/usr/bin/touch", marker],
          start: ["bun", "run.ts"],
        }),
      );
      const stages = staging(root);
      const a = await stages.prepare({ directory: source });
      await expect(stages.approve(a.id, a.revision, [])).rejects.toThrow(
        "approval",
      );
      expect(existsSync(marker)).toBeFalse();
      writeFileSync(join(root, "staging", a.id, "extra"), "change");
      await expect(stages.approve(a.id, a.revision, ["read"])).rejects.toThrow(
        "changed",
      );
      const git = (...args: string[]) => {
        const res = Bun.spawnSync(["git", ...args], {
          cwd: source,
          env: {
            ...process.env,
            GIT_CONFIG_GLOBAL: "/dev/null",
            GIT_CONFIG_NOSYSTEM: "1",
          },
        });
        if (res.exitCode) throw Error("fixture git failed");
        return res.stdout.toString().trim();
      };
      git("init", "-q");
      git("add", "bay.json");
      git(
        "-c",
        "user.name=test",
        "-c",
        "user.email=test@example.invalid",
        "commit",
        "-qm",
        "fixture",
      );
      const b = await stages.prepare({
        git: source,
        revision: git("rev-parse", "HEAD"),
      });
      expect(existsSync(marker)).toBeFalse();
      const deployment = await stages.approve(b.id, b.revision, ["read"]);
      expect(existsSync(marker)).toBeTrue();
      expect(existsSync(join(deployment.path, "bay.json"))).toBeTrue();
    } finally {
      rmSync(root, { recursive: true });
    }
  },
);
import { manager, registry, stopUnit } from "@bay-zero/core";
test.skipIf(process.env.BAY_SYSTEMD !== "1")(
  "activation, bounded restart, reconciliation, deactivation and uninstall",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "bay-manager-"));
    const r = router(),
      { db, close } = await bootstrap(r, join(root, "db"));
    const reg = await registry(db);
    let ready = false;
    const m = manager(root, r, reg, async () => ready, {
      backoffMs: 50,
      startupMs: 2000,
    });
    try {
      const source = join(root, "source");
      mkdirSync(source);
      writeFileSync(
        join(source, "bay.json"),
        JSON.stringify({
          id: "test",
          schema: 1,
          version: "1.0.0",
          kind: "app",
          permissions: [],
          capabilities: [],
          dependencies: {},
          start: ["bun", "run.ts"],
        }),
      );
      writeFileSync(
        join(source, "run.ts"),
        "import {connect} from " +
          JSON.stringify(join(import.meta.dir, "../packages/sdk/index.ts")) +
          "; const {url,token}=JSON.parse(await Bun.stdin.text());connect(url,token)",
      );
      const stage = staging(root),
        a = await stage.prepare({ directory: source });
      const item = await stage.approve(a.id, a.revision, []);
      await reg.save({
        id: item.id,
        scope: "instance",
        revision: item.revision,
        active: false,
        grants: [],
        manifest: item.manifest,
      });
      await expect(m.activate(item.id)).rejects.toThrow("configuration");
      ready = true;
      await m.activate(item.id);
      expect(m.status(item.id)).toBe("running");
      await stopUnit(item.id);
      await Bun.sleep(400);
      expect(m.status(item.id)).toBe("running");
      await m.close();
      await m.reconcile();
      expect(r.registered(item.id)).toBeTrue();
      await m.deactivate(item.id);
      await Bun.sleep(120);
      expect(m.status(item.id)).toBe("stopped");
      expect(existsSync(item.path)).toBeTrue();
      await m.uninstall(item.id);
      expect(await reg.list()).toEqual([]);
      expect(existsSync(item.path)).toBeFalse();
    } finally {
      await m.close();
      await close();
      await r.stop();
      rmSync(root, { recursive: true });
    }
  },
);
