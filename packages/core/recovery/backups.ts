import { join } from "node:path";
import {
  mkdir,
  readFile,
  writeFile,
  readdir,
  rm,
  copyFile,
} from "node:fs/promises";
import {
  generateKeyPairSync,
  createPrivateKey,
  createPublicKey,
} from "node:crypto";
import type { storage } from "../storage";
import type { objectProvider } from "../objects";
import type { auditService } from "../audit";
import { backup } from "./snapshot";
import { fingerprint } from "./archive";
type Kind = "daily" | "weekly" | "protected";
type RecordInfo = {
  id: string;
  sha256: string;
  kind: Kind;
  created: number;
  release: string;
  signer: string;
};
const day = 86400000;
export async function backupManager(
  data: string,
  db: ReturnType<typeof storage>,
  objects: Awaited<ReturnType<typeof objectProvider>>,
  audit: Awaited<ReturnType<typeof auditService>>,
  options: {
    recipient: string;
    release: string;
    directory: string;
    secondary?: string;
    daily?: number;
    weekly?: number;
    interval?: number;
    age?: string;
  },
) {
  const dir = options.directory;
  const daily = options.daily ?? 7,
    weekly = options.weekly ?? 4,
    interval = options.interval ?? 3600000;
  if (![daily, weekly, interval].every((n) => Number.isSafeInteger(n) && n > 0))
    throw Error("bad retention");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const key = join(data, "backup.signer");
  if (!(await Bun.file(key).exists())) {
    const { privateKey } = generateKeyPairSync("ed25519");
    await writeFile(key, privateKey.export({ type: "pkcs8", format: "pem" }), {
      mode: 0o600,
      flag: "wx",
    });
  }
  const signer = createPrivateKey(await readFile(key)),
    trusted = fingerprint(createPublicKey(signer));
  async function list() {
    const results: RecordInfo[] = [];
    for (const file of await readdir(dir)) {
      if (!/^[a-f0-9-]{36}\.json$/.test(file)) continue;
      const info: RecordInfo = JSON.parse(
        await readFile(join(dir, file), "utf8"),
      );
      if (info.id + ".json" !== file) throw Error("invalid backup metadata");
      results.push(info);
    }
    return results.sort((a, b) => b.created - a.created);
  }
  async function remove(id: string) {
    if (!/^[a-f0-9-]{36}$/.test(id)) throw Error("invalid backup");
    for (const suffix of [".json", ".age", ".age.sig"])
      await rm(join(dir, id + suffix), { force: true });
  }
  let busy = false;
  async function create(actor: string, kind: Kind) {
    if (busy) throw Error("backup busy");
    busy = true;
    try {
      await audit.event("backup.create", "intent", actor, kind);
      const { id, sha256 } = await backup(db, objects, {
        ...options,
        configurationKeys: await readFile(
          join(data, "configuration.keys"),
          "utf8",
        ),
        signer,
      });
      const info: RecordInfo = {
        id,
        sha256,
        release: options.release,
        created: Date.now(),
        kind,
        signer: trusted,
      };
      await writeFile(join(dir, id + ".json"), JSON.stringify(info), {
        flag: "wx",
        mode: 0o600,
      });
      if (options.secondary) {
        await mkdir(options.secondary, { recursive: true, mode: 0o700 });
        for (const suffix of [".age", ".age.sig", ".json"])
          await copyFile(
            join(dir, id + suffix),
            join(options.secondary, id + suffix),
          );
      }
      await audit.event("backup.create", "success", actor, id);
      const all = await list();
      for (const type of ["daily", "weekly"] as const)
        for (const old of all
          .filter((x) => x.kind === type)
          .slice(type === "daily" ? daily : weekly)) {
          await audit.event("backup.expire", "intent", actor, old.id);
          await remove(old.id);
          await audit.event("backup.expire", "success", actor, old.id);
        }
      return info;
    } catch (e) {
      await audit.event("backup.create", "failure", actor, kind);
      throw e;
    } finally {
      busy = false;
    }
  }
  async function schedule() {
    if (busy) return;
    const all = await list();
    for (const kind of ["daily", "weekly"] as const) {
      const last = all.find((x) => x.kind === kind);
      if (
        !last ||
        Date.now() - last.created >= (kind === "daily" ? day : 7 * day)
      )
        await create("core", kind);
    }
  }
  const timer = setInterval(
    () => void schedule().catch(() => console.warn("Backup unavailable")),
    interval,
  );
  return {
    close() {
      clearInterval(timer);
    },
    schedule,
    create,
    list,
    trusted,
  };
}
