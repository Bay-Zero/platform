import { systemdRecovery } from "./systemd-recovery";
import { test, expect } from "bun:test";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, rmSync } from "node:fs";
import { generateKeyPairSync, sign, createHash } from "node:crypto";
import { layout } from "../installer/layout";
test.skipIf(process.platform !== "linux")(
  "signed layout starts with no Apps and preserves state on rerun",
  async () => {
    const base = mkdtempSync(join(tmpdir(), "bay-install-"));
    const root = join(base, "install"),
      units = join(base, "units");
    const supervisor = generateKeyPairSync("ed25519");
    const pins = { platform: "", supervisor: "" };
    try {
      for (const target of ["platform", "supervisor"] as const) {
        const path = join(base, target);
        const build = Bun.spawn(
          [
            "bun",
            "build",
            target === "platform"
              ? "packages/core/entry.ts"
              : "packages/supervisor/index.ts",
            "--compile",
            "--outfile",
            path,
          ],
          { stdout: "ignore" },
        );
        expect(await build.exited).toBe(0);
        const pair =
          target === "supervisor" ? supervisor : generateKeyPairSync("ed25519");
        pins[target] = String(
          pair.publicKey.export({ format: "pem", type: "spki" }),
        );
        const hash = createHash("sha256");
        for await (const part of Bun.file(path).stream()) hash.update(part);
        const manifest = JSON.stringify({
          format: 1,
          revision: "test",
          schema: 1,
          permissions: [],
          target,
          sha256: hash.digest("hex"),
        });
        await Bun.write(
          path + ".json",
          JSON.stringify({
            manifest,
            signature: sign(
              null,
              Buffer.from(manifest),
              pair.privateKey,
            ).toString("base64"),
          }),
        );
      }
      await layout(root, base, pins, units);
      const env = join(root, ".env");
      await Bun.write(env, "BAY_PORT=0\n");
      const token = join(root, "data/setup-token");
      const child = Bun.spawn([join(root, "recovery/supervisor"), "run"], {
        env: { BAY_ROOT: root, BAY_PORT: "0" },
        stdout: "ignore",
      });
      try {
        const end = Date.now() + 10000;
        while (Date.now() < end) {
          if (
            JSON.parse(
              await Bun.file(join(root, "platform/platform/slots.json")).text(),
            ).active
          )
            break;
          await Bun.sleep(50);
        }
        expect(
          JSON.parse(
            await Bun.file(join(root, "platform/platform/slots.json")).text(),
          ).active,
        ).toBe("a");
      } finally {
        child.kill();
        await child.exited;
      }
      const original = await Bun.file(token).text();
      await layout(root, base, pins, units);
      expect(await Bun.file(env).text()).toBe("BAY_PORT=0\n");
      expect((await Bun.file(token).text()) === original).toBe(true);
      await expect(
        layout(
          root,
          base,
          { supervisor: pins.platform, platform: pins.supervisor },
          units,
        ),
      ).rejects.toThrow("rotation");
      if (process.env.BAY_SYSTEMD === "1") {
        await systemdRecovery(root, units, pins, supervisor.privateKey);
        expect((await Bun.file(token).text()) === original).toBe(true);
      }
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  },
  60000,
);
