import { join } from "node:path";
import { readFile, mkdir, readdir } from "node:fs/promises";
import {
  releases,
  verifyRelease,
  persist,
  type Target,
  type Pins,
} from "../../supervisor/releases";
import type { backupManager } from "./backups";
import type { auditService } from "../audit";
export async function updateManager(
  root: string,
  backups: Awaited<ReturnType<typeof backupManager>>,
  audit: Awaited<ReturnType<typeof auditService>>,
  restart: () => void,
) {
  const dir = join(root, "staging", "releases"),
    recovery = join(root, "recovery");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const pins: Pins = JSON.parse(
    await readFile(join(recovery, "pins.json"), "utf8"),
  );
  const managers = {
    platform: await releases(join(root, "platform"), "platform", pins),
    supervisor: await releases(join(root, "platform"), "supervisor", pins),
  };
  let busy = false;
  async function candidate(id: string, target: Target) {
    if (!/^[a-f0-9]{64}$/.test(id)) throw Error("bad release id");
    const signed = JSON.parse(await readFile(join(dir, id + ".json"), "utf8"));
    const manifest = verifyRelease(target, pins, signed);
    if (manifest.sha256 !== id) throw Error("mismatch");
    return { signed, manifest };
  }
  return async (
    op: string,
    v: Record<string, unknown>,
    actor: { role: string; id: string },
  ) => {
    if (
      actor.role !== "Admin" ||
      (v.target !== "platform" && v.target !== "supervisor")
    )
      throw Error("denied");
    const target = v.target,
      manager = managers[target];
    if (op === "list") {
      const candidates = [];
      for (const file of await readdir(dir)) {
        if (!file.endsWith(".json")) continue;
        try {
          candidates.push(
            (await candidate(file.slice(0, -5), target)).manifest,
          );
        } catch {}
      }
      return { candidates, state: await manager.state() };
    }
    if (busy || !["stage", "activate", "confirm", "rollback"].includes(op))
      throw Error("bad request");
    busy = true;
    try {
      if (await Bun.file(join(recovery, "supervisor.request")).exists())
        throw Error("supervisor update pending");
      await audit.event("update." + op, "intent", actor.id, target);

      if (op === "stage") {
        if (
          typeof v.sha256 !== "string" ||
          !Array.isArray(v.permissions) ||
          !v.permissions.every((x) => typeof x === "string")
        )
          throw Error("bad release");
        const { signed, manifest } = await candidate(v.sha256, target);
        if (manifest.schema !== 1 || manifest.revision !== v.revision)
          throw Error("migration required");
        const snapshot = await backups.create(actor.id, "protected");
        await manager.stage(join(dir, v.sha256), signed, {
          revision: manifest.revision,
          schema: 1,
          permissions: v.permissions,
          backup: snapshot.id,
          defer: true,
        });
      } else if (op === "confirm") await manager.confirm();
      else if (op === "rollback") await manager.rollback();
      else if (typeof v.revision === "string")
        await manager.activate(v.revision);
      else throw Error("missing revision");
      await audit.event("update." + op, "success", actor.id, target);
      if (op === "activate" || op === "rollback") {
        if (target === "platform") restart();
        else
          await persist(join(recovery, "supervisor.request"), { action: op });
      }
      return {};
    } catch (e) {
      await audit.event("update." + op, "failure", actor.id, target);
      throw e;
    } finally {
      busy = false;
    }
  };
}
