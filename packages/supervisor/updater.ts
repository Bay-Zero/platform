// A separate systemd unit runs this fixed-purpose updater. It receives no command from the release.
import { join } from "node:path";
import { readFile, rename, symlink, rm } from "node:fs/promises";
import { releases } from "./releases";
export async function replaceSupervisor(
  root: string,
  restart: () => Promise<boolean>,
) {
  const recovery = join(root, "recovery");
  const pins = JSON.parse(await readFile(join(recovery, "pins.json"), "utf8"));
  const manager = await releases(join(root, "platform"), "supervisor", pins);
  return manager.boot(async (path) => {
    const temp = join(recovery, "link-" + crypto.randomUUID());
    await symlink(path, temp);
    await rename(temp, join(recovery, "supervisor"));
    return restart();
  });
}
if (import.meta.main) {
  const root = process.env.BAY_ROOT ?? "/opt/bay-zero",
    dir = join(root, "recovery");
  const unit = process.argv[2];
  if (!unit || !/^bay-zero(?:-[a-f0-9-]+)?\.service$/.test(unit))
    throw Error("invalid unit");
  await replaceSupervisor(root, async () => {
    const status = await Bun.spawn(["systemctl", "--user", "restart", unit], {
      stdout: "ignore",
      stderr: "ignore",
    }).exited;
    if (status !== 0) return false;
    await Bun.sleep(Number(process.env.BAY_HEALTH_MS ?? 5000));
    return (
      (await Bun.spawn(["systemctl", "--user", "is-active", "--quiet", unit])
        .exited) === 0
    );
  });
  // Keep the path trigger durable until the selected slot is healthy. On
  // interruption the next run sees testing=true and restores the active slot.
  await rm(join(dir, "supervisor.request"), { force: true });
}
