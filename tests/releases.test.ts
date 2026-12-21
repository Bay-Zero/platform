import { generateKeyPairSync, sign, createHash } from "node:crypto";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, rmSync } from "node:fs";
import { test, expect } from "bun:test";
import {
  releases,
  validatePins,
  verifyRelease,
} from "../packages/supervisor/releases";
test("distinct release roots, exact approval, digest, trial interruption and safe rollback", async () => {
  const root = mkdtempSync(join(tmpdir(), "bay-release-"));
  const pair = () =>
    generateKeyPairSync("ed25519", {
      publicKeyEncoding: { type: "spki", format: "pem" },
    });
  const a = pair(),
    b = pair(),
    pins = { platform: a.publicKey, supervisor: b.publicKey };
  try {
    expect(() => validatePins({ ...pins, supervisor: a.publicKey })).toThrow();
    const artifact = join(root, "build");
    const manager = await releases(root, "platform", pins);
    async function stage(
      revision: string,
      damaged = false,
      permissions = ["files"],
    ) {
      const manifest = JSON.stringify({
        format: 1,
        target: "platform",
        revision,
        schema: 1,
        permissions: ["files"],
        sha256: createHash("sha256").update(revision).digest("hex"),
      });
      const signed = {
        manifest,
        signature: sign(null, Buffer.from(manifest), a.privateKey).toString(
          "base64",
        ),
      };
      expect(() => verifyRelease("supervisor", pins, signed)).toThrow();
      await Bun.write(artifact, damaged ? "bad" : revision);
      await manager.stage(artifact, signed, {
        revision,
        schema: 1,
        permissions,
        backup: "verified",
      });
    }
    await expect(stage("one", true)).rejects.toThrow("damaged");
    await expect(stage("one", false, [])).rejects.toThrow("approved");
    await stage("one");
    expect(await manager.boot(async () => true)).toBe("a");
    await stage("two");
    expect(await manager.boot(async (path) => path.endsWith("a"))).toBe("a");
    await stage("three");
    const hold = Promise.withResolvers<boolean>();
    const boot = manager.boot(async (path) =>
      path.endsWith("b") ? hold.promise : true,
    );
    while (!(await manager.state()).testing) await Bun.sleep(5);
    const restart = await releases(root, "platform", pins);
    expect(await restart.boot(async (path) => path.endsWith("a"))).toBe("a");
    hold.resolve(false);
    await boot;
    await stage("four");
    expect(await manager.boot(async () => true)).toBe("b");
    await manager.rollback();
    await manager.safe(true);
    expect(await manager.boot(async (_, safe) => safe)).toBe("a");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
import { supervise } from "../packages/supervisor/process";
test.skipIf(process.platform !== "linux")(
  "Supervisor starts a child, checks readiness, restarts and stops",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "bay-child-"));
    const pair = () =>
      generateKeyPairSync("ed25519", {
        publicKeyEncoding: { type: "spki", format: "pem" },
      });
    const a = pair(),
      pins = { platform: a.publicKey, supervisor: pair().publicKey };
    const manager = await releases(root, "platform", pins);
    const body =
      '#!/bin/sh\n[ "$BAY_RELEASE" = one ] || exit 1\nprintf "%s" "$$" > "$BAY_READY"\necho "$$" >> "$OUT"\nexec /bin/sleep 30\n';
    const path = join(root, "candidate"),
      out = join(root, "pids");
    await Bun.write(path, body);
    const manifest = JSON.stringify({
      format: 1,
      target: "platform",
      revision: "one",
      schema: 1,
      permissions: [],
      sha256: createHash("sha256").update(body).digest("hex"),
    });
    await manager.stage(
      path,
      {
        manifest,
        signature: sign(null, Buffer.from(manifest), a.privateKey).toString(
          "base64",
        ),
      },
      { revision: "one", permissions: [], schema: 1 },
    );
    const sup = supervise(
      manager,
      root,
      { OUT: out },
      { pollMs: 5, restartMs: 10 },
    );
    const done = sup.run();
    try {
      const end = performance.now() + 2000;
      while (!(await manager.state()).active && performance.now() < end)
        await Bun.sleep(5);
      const pid = Number(await Bun.file(out).text());
      if (!Number.isInteger(pid) || pid <= 1) throw Error("bad pid");
      process.kill(pid, "SIGTERM");
      while (
        (await Bun.file(out).text()).trim().split("\n").length < 2 &&
        performance.now() < end
      )
        await Bun.sleep(5);
      expect((await Bun.file(out).text()).trim().split("\n")).toHaveLength(2);
    } finally {
      await sup.stop();
      await done;
      rmSync(root, { recursive: true, force: true });
    }
  },
);
import { replaceSupervisor } from "../packages/supervisor/updater";
import { mkdir, readlink } from "node:fs/promises";
test("independent Supervisor updater reverts failed health and leaves staged code inactive", async () => {
  const root = mkdtempSync(join(tmpdir(), "bay-updater-"));
  const pair = () =>
    generateKeyPairSync("ed25519", {
      publicKeyEncoding: { type: "spki", format: "pem" },
    });
  const b = pair(),
    pins = { platform: pair().publicKey, supervisor: b.publicKey };
  try {
    const recovery = join(root, "recovery");
    await mkdir(recovery);
    await Bun.write(join(recovery, "pins.json"), JSON.stringify(pins));
    const manager = await releases(join(root, "platform"), "supervisor", pins);
    async function stage(revision: string) {
      const manifest = JSON.stringify({
        format: 1,
        target: "supervisor",
        revision,
        schema: 1,
        permissions: [],
        sha256: createHash("sha256").update(revision).digest("hex"),
      });
      const path = join(root, "build");
      await Bun.write(path, revision);
      await manager.stage(
        path,
        {
          manifest,
          signature: sign(null, Buffer.from(manifest), b.privateKey).toString(
            "base64",
          ),
        },
        {
          revision,
          permissions: [],
          schema: 1,
          backup: "verified",
          defer: true,
        },
      );
    }
    await stage("one");
    await manager.activate("one");
    expect(await replaceSupervisor(root, async () => true)).toBe("a");
    await stage("two");
    expect(await replaceSupervisor(root, async () => true)).toBe("a");
    await expect(manager.activate("wrong")).rejects.toThrow();
    await manager.activate("two");
    let count = 0;
    expect(await replaceSupervisor(root, async () => ++count === 2)).toBe("a");
    expect(await readlink(join(recovery, "supervisor"))).toEndWith("/a");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

import { rotate } from "../packages/supervisor/rotation";
import { persist } from "../packages/supervisor/releases";
test("offline rotation verifies the exact active manifest and survives either side of the pin switch", async () => {
  const root = mkdtempSync(join(tmpdir(), "bay-rotate-"));
  try {
    const pair = () =>
      generateKeyPairSync("ed25519", {
        publicKeyEncoding: { type: "spki", format: "pem" },
      });
    const old = pair(),
      next = pair(),
      pins = { platform: old.publicKey, supervisor: pair().publicKey };
    await mkdir(join(root, "recovery"));
    const file = join(root, "recovery/pins.json");
    await persist(file, pins);
    const dir = join(root, "platform");
    const manager = await releases(dir, "platform", pins);
    const manifest = JSON.stringify({
      format: 1,
      revision: "one",
      schema: 1,
      permissions: [],
      target: "platform",
      sha256: createHash("sha256").update("test").digest("hex"),
    });
    const signed = (key: ReturnType<typeof pair>, text = manifest) => ({
      manifest: text,
      signature: sign(null, Buffer.from(text), key.privateKey).toString(
        "base64",
      ),
    });
    const source = join(root, "bin");
    await Bun.write(source, "test");
    await manager.stage(source, signed(old), {
      revision: "one",
      schema: 1,
      permissions: [],
    });
    const change = (e = signed(next)) =>
      rotate(root, "platform", next.publicKey, e);
    await expect(change()).rejects.toThrow("finish update");
    await manager.boot(async () => true);
    await expect(change(signed(next, manifest + " "))).rejects.toThrow(
      "active manifest",
    );
    await expect(change(signed(old))).rejects.toThrow("signature");
    expect(await Bun.file(file).json()).toEqual(pins);
    await change();
    expect((await manager.check("a")).manifest.revision).toBe("one");
    const updated = await Bun.file(file).json();
    expect(updated).toEqual({ ...pins, platform: next.publicKey });
    const fresh = await releases(dir, "platform", updated);
    expect((await fresh.check("a")).manifest.revision).toBe("one");
    expect(() => verifyRelease("platform", updated, signed(old))).toThrow();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
