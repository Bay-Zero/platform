import { join } from "node:path";
import { readFile, mkdir, writeFile, symlink, lstat } from "node:fs/promises";
import {
  releases,
  verifyRelease,
  validatePins,
  type Pins,
} from "../packages/supervisor/releases";
export async function layout(
  root: string,
  bundle: string,
  pins: Pins,
  unitDir: string,
) {
  if (!/^\/[a-zA-Z0-9_./-]+$/.test(root))
    throw Error("unsupported installation path");
  validatePins(pins);
  const recovery = join(root, "recovery");
  for (const dir of [
    "recovery",
    "backups",
    "logs",
    "tmp",
    "platform",
    "staging",
    "deployments/apps",
    "deployments/services",
    "deployments/providers",
  ])
    await mkdir(join(root, dir), { recursive: true, mode: 0o700 });
  const pinFile = join(recovery, "pins.json");
  if (await Bun.file(pinFile).exists()) {
    const old: Pins = JSON.parse(await readFile(pinFile, "utf8"));
    if (old.platform !== pins.platform || old.supervisor !== pins.supervisor)
      throw Error("explicit key rotation required");
  } else
    await writeFile(pinFile, JSON.stringify(pins), { flag: "wx", mode: 0o600 });
  for (const target of ["platform", "supervisor"] as const) {
    const manager = await releases(join(root, "platform"), target, pins);
    const state = await manager.state();
    if (state.active) {
      await manager.check(state.active);
      continue;
    }
    if (!state.trial) {
      const signed = JSON.parse(
        await readFile(join(bundle, target + ".json"), "utf8"),
      );
      const manifest = verifyRelease(target, pins, signed);
      await manager.stage(join(bundle, target), signed, {
        revision: manifest.revision,
        schema: 1,
        permissions: [],
      });
    }
    if (target === "supervisor")
      await manager.boot(async (path) => {
        const link = join(recovery, "supervisor");
        if (!(await lstat(link).catch(() => undefined)))
          await symlink(path, link);
        return true;
      });
  }
  const env = join(root, ".env");
  if (!(await Bun.file(env).exists()))
    await writeFile(
      env,
      "BAY_PORT=3774\nBAY_BACKUPS=" +
        join(root, "backups") +
        "\nBAY_BUN=" +
        join(root, "bin/bun") +
        "\n",
      { flag: "wx", mode: 0o600 },
    );
  await mkdir(unitDir, { recursive: true });
  const common =
    "[Service]\nEnvironmentFile=" +
    env +
    "\nEnvironment=BAY_ROOT=" +
    root +
    "\nUMask=0077\nNoNewPrivileges=yes\n";
  await writeFile(
    join(unitDir, "bay-zero.service"),
    common +
      "Type=notify\nNotifyAccess=all\nExecStart=" +
      recovery +
      "/supervisor run\nRestart=on-failure\nRestartSec=3\n[Install]\nWantedBy=default.target\n",
  );
  await writeFile(
    join(unitDir, "bay-zero-update.service"),
    common +
      "Type=oneshot\nExecStart=" +
      root +
      "/bin/updater bay-zero.service\n",
  );
  await writeFile(
    join(unitDir, "bay-zero-update.path"),
    "[Path]\nPathExists=" +
      recovery +
      "/supervisor.request\n[Install]\nWantedBy=default.target\n",
  );
}
if (import.meta.main) {
  const [root, bundle, platform, supervisor, unitDir] = process.argv.slice(2);
  if (!root || !bundle || !platform || !supervisor || !unitDir)
    throw Error("missing installer arguments");
  await layout(
    root,
    bundle,
    {
      platform: await readFile(platform, "utf8"),
      supervisor: await readFile(supervisor, "utf8"),
    },
    unitDir,
  );
}
