import { holdRestored } from "./hold";
import { join } from "node:path";
import {
  readFile,
  mkdir,
  writeFile,
  rename,
  rm,
  lstat,
  unlink,
} from "node:fs/promises";
import { timingSafeEqual } from "node:crypto";
import { credential, verifier } from "../identity";
import { bootstrap } from "../storage";
import { objectProvider } from "../objects";
import { router } from "../index";
import { configuration } from "../configuration";
import { hostKeys } from "../administration";
import { fileSettings } from "../file-settings";
import { auditService } from "../audit";
import { restoreSnapshot } from "./snapshot";
async function emptyHost(root: string) {
  try {
    await lstat(join(root, "data"));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return;
    throw e;
  }
  throw Error("existing data directory");
}
export function hostRestore(root: string, release: string, ttlMs = 600000) {
  const staging = join(root, "staging"),
    tokenPath = join(root, "recovery", "restore.verifier");
  async function issue() {
    await emptyHost(root);
    await mkdir(join(root, "recovery"), { recursive: true, mode: 0o700 });
    const value = credential();
    const tmp = tokenPath + "." + crypto.randomUUID();
    await writeFile(
      tmp,
      JSON.stringify({ hash: verifier(value), expires: Date.now() + ttlMs }),
      { mode: 0o600, flag: "wx" },
    );
    await rename(tmp, tokenPath);
    return value;
  }
  async function stage(
    token: string,
    input: {
      archive: string;
      trusted: string;
      identity: Uint8Array;
      age?: string;
    },
  ) {
    await emptyHost(root);
    const challenge = JSON.parse(await readFile(tokenPath, "utf8"));
    if (
      Date.now() >= challenge.expires ||
      !timingSafeEqual(
        Buffer.from(challenge.hash),
        Buffer.from(verifier(token)),
      )
    )
      throw Error("invalid restore token");
    await unlink(tokenPath);
    const id = crypto.randomUUID(),
      path = join(staging, id);
    await mkdir(staging, { recursive: true, mode: 0o700 });
    await mkdir(path, { mode: 0o700 });
    const r = router(),
      stops: (() => unknown)[] = [() => r.stop()];
    try {
      try {
        const b = await bootstrap(r, join(path, "bay.sqlite"));
        stops.push(b.close);
        const objects = await objectProvider(r, {
          root: join(path, "objects"),
        });
        stops.push(objects.close);
        const meta = await restoreSnapshot(b.db, objects, {
          ...input,
          release,
        });
        await writeFile(
          join(path, "configuration.keys"),
          meta.configurationKeys,
          { flag: "wx", mode: 0o600 },
        );
        await holdRestored(b.db);
        const settings = await configuration(b.db, hostKeys(path), {
          database: "sqlite",
        });
        // Empty-host restores write to a fresh local store. Never mutate the source bucket.
        const store = await fileSettings(settings, path);
        if ((await store.read()).s3)
          await store.select("host.restore", { kind: "local" });
        const audit = await auditService(r, b.db);
        stops.push(audit.close);
        await audit.event("restore.verified", "success", "host.restore", id);
      } finally {
        for (const stop of stops.reverse()) await stop();
      }
      await writeFile(
        join(path, "verified.json"),
        JSON.stringify({ id, release, signer: input.trusted }),
        { mode: 0o600, flag: "wx" },
      );
      return id;
    } catch (e) {
      await rm(path, { recursive: true, force: true });
      throw e;
    }
  }
  async function activate(id: string) {
    await emptyHost(root);
    if (!/^[a-f0-9-]{36}$/.test(id)) throw Error("bad staging id");
    const path = join(staging, id),
      info = JSON.parse(await readFile(join(path, "verified.json"), "utf8"));
    if (info.id !== id || info.release !== release)
      throw Error("unverified restore");
    const r = router();
    try {
      const b = await bootstrap(r, join(path, "bay.sqlite"));
      try {
        const audit = await auditService(r, b.db);
        try {
          await audit.event("restore.activate", "intent", "host.restore", id);
        } finally {
          audit.close();
        }
      } finally {
        await b.close();
      }
    } finally {
      await r.stop();
    }
    await rename(path, join(root, "data"));
  }
  return { issue, stage, activate };
}
