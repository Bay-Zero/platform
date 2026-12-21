import { join } from "node:path";
import { sign, createHash, type KeyObject } from "node:crypto";
import { readlink } from "node:fs/promises";
import { persist, releases, type Pins } from "../packages/supervisor/releases";
import { expect } from "bun:test";

export async function systemdRecovery(
  root: string,
  units: string,
  pins: Pins,
  key: KeyObject,
) {
  const unit = "bay-zero-" + crypto.randomUUID() + ".service";
  const env = {
    ...process.env,
    BAY_ROOT: root,
    BAY_UNIT: unit,
    BAY_HEALTH_MS: "100",
    SYSTEMD_PAGER: "cat",
  };
  async function run(...cmd: string[]) {
    const child = Bun.spawn(cmd, { env, stdout: "ignore", stderr: "inherit" });
    if ((await child.exited) !== 0)
      throw Error("fixture command failed: " + cmd.join(" "));
  }
  const control = (...args: string[]) => run("systemctl", "--user", ...args);
  const recovery = (action: string) => run("sh", "scripts/recovery", action);
  const original = await Bun.file(join(units, "bay-zero.service")).text();
  const path = join(units, unit);
  await Bun.write(
    path,
    original.replace(
      "[Service]",
      "[Service]\nTimeoutStartSec=5s\nTimeoutStopSec=5s",
    ),
  );
  const updater = join(root, "bin/updater");
  await run(
    "bun",
    "build",
    "packages/supervisor/updater.ts",
    "--compile",
    "--outfile",
    updater,
  );
  const update = unit.replace(".service", "-update");
  const trigger = join(root, "recovery/supervisor.request");
  const serviceFile = join(units, update + ".service"),
    pathFile = join(units, update + ".path");
  const updaterUnit = await Bun.file(
    join(units, "bay-zero-update.service"),
  ).text();
  const exec = updaterUnit.replace(
    "/bin/updater bay-zero.service",
    "/bin/updater " + unit,
  );
  if (!exec.includes("/bin/updater " + unit))
    throw Error("missing isolated target");
  await Bun.write(
    serviceFile,
    exec.replace("[Service]", "[Service]\nEnvironment=BAY_HEALTH_MS=100"),
  );
  await Bun.write(
    pathFile,
    await Bun.file(join(units, "bay-zero-update.path")).text(),
  );
  const manager = await releases(join(root, "platform"), "supervisor", pins);
  const platform = await releases(join(root, "platform"), "platform", pins);
  const link = join(root, "recovery/supervisor");
  async function trial(revision: string, source: string, interrupt = false) {
    // Each scenario starts with a fresh systemd restart budget for this disposable unit.
    await control("reset-failed", unit);
    const hash = createHash("sha256");
    for await (const part of Bun.file(source).stream()) hash.update(part);
    const manifest = JSON.stringify({
      format: 1,
      revision,
      schema: 1,
      permissions: [],
      target: "supervisor",
      sha256: hash.digest("hex"),
    });
    await manager.stage(
      source,
      {
        manifest,
        signature: sign(null, Buffer.from(manifest), key).toString("base64"),
      },
      { revision, schema: 1, permissions: [], backup: "fixture" },
    );
    await persist(trigger, { action: "activate" });
    const end = Date.now() + 15000;
    if (interrupt) {
      while (!(await readlink(link)).endsWith("/b")) {
        if (Date.now() > end) throw Error("candidate did not start");
        await Bun.sleep(20);
      }
      await control("stop", update + ".path");
      await control("stop", update + ".service");
      expect(await Bun.file(trigger).exists()).toBe(true);
      expect((await manager.state()).testing).toBe(true);
      await control("start", update + ".path");
    }
    while (await Bun.file(trigger).exists()) {
      if (Date.now() > end) throw Error("updater timeout");
      await Bun.sleep(50);
    }
    await control("is-active", "--quiet", unit);
  }
  await control("link", "--runtime", path, serviceFile, pathFile);
  try {
    await control("start", unit, update + ".path");
    await recovery("status");
    await recovery("safe");
    expect((await platform.state()).safe).toBe(true);
    await recovery("normal");
    expect((await platform.state()).safe).toBe(false);
    const broken = join(root, "never-ready");
    await Bun.write(broken, "#!/bin/sh\nexec /bin/sleep 60\n");
    await trial("unhealthy", broken);
    expect((await manager.state()).active).toBe("a");
    expect(await readlink(link)).toEndWith("/a");
    await trial("interrupt", broken, true);
    expect((await manager.state()).active).toBe("a");
    expect(await readlink(link)).toEndWith("/a");
    await trial("healthy", (await manager.check("a")).path);
    expect((await manager.state()).active).toBe("b");
    expect(await readlink(link)).toEndWith("/b");
    await recovery("restart");
    await recovery("stop");
  } finally {
    try {
      await control("stop", update + ".path", update + ".service", unit);
    } finally {
      await control(
        "disable",
        "--runtime",
        unit,
        update + ".path",
        update + ".service",
      );
    }
  }
}
