// Standalone recovery code. Keep this module independent of Core and the SDK.
import { createPublicKey, verify, createHash } from "node:crypto";
import {
  open,
  mkdir,
  readFile,
  rename,
  rm,
  copyFile,
  chmod,
  lstat,
} from "node:fs/promises";
import { join } from "node:path";
export type Target = "platform" | "supervisor";
export type Pins = Record<Target, string>;
export type Manifest = {
  format: 1;
  revision: string;
  target: Target;
  sha256: string;
  schema: number;
  permissions: string[];
};
type Signed = { manifest: string; signature: string };
type Slot = "a" | "b";
type State = {
  active?: Slot;
  previous?: Slot;
  staged?: Slot;
  trial?: Slot;
  testing?: boolean;
  safe?: boolean;
};
export async function persist(path: string, value: unknown) {
  const tmp = path + "." + crypto.randomUUID();
  const f = await open(tmp, "wx", 0o600);
  try {
    await f.writeFile(JSON.stringify(value));
    await f.sync();
  } finally {
    await f.close();
  }
  await rename(tmp, path);
  if (process.platform === "linux") {
    const dir = await open(join(path, ".."), "r");
    try {
      await dir.sync();
    } finally {
      await dir.close();
    }
  }
}
function publicKey(pem: string) {
  if (!pem.startsWith("-----BEGIN PUBLIC KEY-----"))
    throw Error("public key required");
  const key = createPublicKey(pem);
  if (key.asymmetricKeyType !== "ed25519") throw Error("invalid key");
  return key;
}
export function validatePins(pins: Pins) {
  if (publicKey(pins.platform).equals(publicKey(pins.supervisor)))
    throw Error("distinct pins required");
}
export function verifyRelease(target: Target, pins: Pins, signed: Signed) {
  validatePins(pins);
  if (
    !verify(
      null,
      Buffer.from(signed.manifest),
      publicKey(pins[target]),
      Buffer.from(signed.signature, "base64"),
    )
  )
    throw Error("invalid release signature");
  const m: Manifest = JSON.parse(signed.manifest);
  if (
    m.format !== 1 ||
    m.target !== target ||
    typeof m.revision !== "string" ||
    !/^[a-zA-Z0-9._-]+$/.test(m.revision) ||
    !/^[a-f0-9]{64}$/.test(m.sha256) ||
    !Number.isSafeInteger(m.schema) ||
    m.schema < 1 ||
    !Array.isArray(m.permissions) ||
    !m.permissions.every((s) => typeof s === "string" && s.length > 0)
  )
    throw Error("incompatible release");
  return m;
}
async function digest(path: string) {
  if (!(await lstat(path)).isFile()) throw Error("regular artifact required");
  const hash = createHash("sha256");
  for await (const part of Bun.file(path).stream()) hash.update(part);
  return hash.digest("hex");
}
export async function releases(root: string, target: Target, pins: Pins) {
  validatePins(pins);
  const dir = join(root, target),
    stateFile = join(dir, "slots.json");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const state = async (): Promise<State> =>
    JSON.parse(
      await readFile(stateFile, "utf8").catch((e) => {
        if (e.code === "ENOENT") return "{}";
        throw e;
      }),
    );
  const save = (s: State) => persist(stateFile, s);
  async function check(slot: Slot) {
    if (slot !== "a" && slot !== "b") throw Error("bad slot");
    const path = join(dir, slot);
    const envelope: Signed & { transition?: string } = JSON.parse(
      await readFile(path + ".json", "utf8"),
    );
    // Both signatures cover identical bytes. Only the currently pinned key can authorize boot.
    let signed: Signed = {
      manifest: envelope.manifest,
      signature: envelope.signature,
    };
    let manifest: Manifest;
    try {
      manifest = verifyRelease(target, pins, signed);
    } catch (e) {
      if (!envelope.transition) throw e;
      signed = { manifest: envelope.manifest, signature: envelope.transition };
      manifest = verifyRelease(target, pins, signed);
    }
    if ((await digest(path)) !== manifest.sha256)
      throw Error("damaged artifact");
    return { path, manifest, signed };
  }
  async function stage(
    source: string,
    signed: Signed,
    approval: {
      revision: string;
      permissions: string[];
      schema: number;
      backup?: string;
      defer?: boolean;
    },
  ) {
    const s = await state();
    if (s.trial || s.previous || s.staged)
      throw Error("confirm or rollback first");
    const m = verifyRelease(target, pins, signed);
    if (
      m.schema !== approval.schema ||
      approval.revision !== m.revision ||
      m.permissions.some((k) => !approval.permissions.includes(k)) ||
      (s.active && !approval.backup)
    )
      throw Error("release not approved");
    const next = s.active === "a" ? "b" : "a",
      path = join(dir, next),
      tmp = path + "." + crypto.randomUUID();
    try {
      await copyFile(source, tmp);
      if ((await digest(tmp)) !== m.sha256) throw Error("damaged artifact");
      await chmod(tmp, 0o500);
      const f = await open(tmp, "r");
      try {
        await f.sync();
      } finally {
        await f.close();
      }
      await rename(tmp, path);
      await persist(path + ".json", signed);
      await save(
        approval.defer ? { ...s, staged: next } : { ...s, trial: next },
      );
    } finally {
      await rm(tmp, { force: true });
    }
  }
  async function boot(
    start: (path: string, safe: boolean, revision: string) => Promise<boolean>,
  ) {
    const s = await state();
    if (s.trial) {
      const trial = s.trial;
      if (!s.testing && !s.safe) {
        await save({ ...s, testing: true });
        const healthy = await check(trial)
          .then(({ path, manifest }) => start(path, false, manifest.revision))
          .catch(() => false);
        if (healthy) {
          await save({
            active: trial,
            ...(s.active && { previous: s.active }),
          });
          return trial;
        }
      }
      delete s.trial;
      delete s.testing;
      await save(s);
    }
    if (!s.active) throw Error("no healthy release");
    const { path, manifest } = await check(s.active);
    if (!(await start(path, !!s.safe, manifest.revision)))
      throw Error("startup failed");
    return s.active;
  }
  return {
    state,
    stage,
    boot,
    check,
    async activate(revision: string) {
      const s = await state();
      if (
        s.safe ||
        !s.staged ||
        (await check(s.staged)).manifest.revision !== revision
      )
        throw Error("no matching staged revision");
      s.trial = s.staged;
      delete s.staged;
      await save(s);
    },
    async safe(enabled: boolean) {
      await save({ ...(await state()), safe: enabled });
    },
    async confirm() {
      const s = await state();
      if (!s.active || s.trial) throw Error("no active release");
      await check(s.active);
      delete s.previous;
      await save(s);
    },
    async rollback() {
      const s = await state();
      if (!s.previous || s.trial) throw Error("rollback unavailable");
      await check(s.previous);
      await save({ active: s.previous, safe: !!s.safe });
    },
  };
}
