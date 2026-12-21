import { join, resolve } from "node:path";
import {
  open,
  rm,
  link,
  readFile,
  writeFile,
  copyFile,
  mkdtemp,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import {
  createHash,
  createPublicKey,
  sign,
  verify,
  type KeyObject,
} from "node:crypto";
// Only ciphertext is written by the backup path. Publish only after age and fsync succeed.
export async function encryptBackup(
  directory: string,
  recipient: string,
  source: AsyncIterable<Uint8Array>,
  signer: KeyObject,
  age = "age",
) {
  if (!/^age1[a-z0-9]{58}$/.test(recipient))
    throw Error("recovery public key required");
  const id = crypto.randomUUID(),
    path = join(directory, id + ".age"),
    temp = path + ".partial";
  const handle = await open(temp, "wx", 0o600);
  try {
    const child = Bun.spawn([age, "--encrypt", "--recipient", recipient], {
      stdin: "pipe",
      stdout: handle.fd,
      stderr: "ignore",
    });
    try {
      for await (const part of source) {
        await child.stdin.write(part);
        await child.stdin.flush();
      }
      await child.stdin.end();
      if ((await child.exited) !== 0) throw Error("backup encryption failed");
      await handle.sync();
    } finally {
      if (child.exitCode === null) child.kill();
      await child.exited;
    }
    const sha256 = await checksum(temp);
    if (signer.asymmetricKeyType !== "ed25519") throw Error("invalid signer");
    const publicKey = createPublicKey(signer).export({
      format: "pem",
      type: "spki",
    });
    const signature = sign(
      null,
      Buffer.from("bay-zero-archive-v1:" + sha256),
      signer,
    ).toString("base64");
    await writeFile(path + ".sig", JSON.stringify({ publicKey, signature }), {
      flag: "wx",
      mode: 0o600,
    });
    await link(temp, path);
    return { id, path, sha256 };
  } finally {
    await handle.close();
    await rm(temp, { force: true });
  }
}
// Consumers must keep output isolated until authentication of the complete stream.
async function checksum(path: string) {
  const digest = createHash("sha256");
  for await (const chunk of Bun.file(path).stream()) digest.update(chunk);
  return digest.digest("hex");
}
export function fingerprint(key: KeyObject) {
  return createHash("sha256")
    .update(key.export({ format: "der", type: "spki" }))
    .digest("hex");
}
export async function decryptToStaging(
  archive: string,
  trusted: string,
  identity: Uint8Array,
  consume: (bytes: ReadableStream<Uint8Array>) => Promise<void>,
  age = "age",
) {
  const dir = await mkdtemp(join(tmpdir(), "bay-verify-"));
  try {
    const path = join(dir, "input");
    await copyFile(archive, path);
    const { publicKey, signature } = JSON.parse(
      await readFile(archive + ".sig", "utf8"),
    );
    const key = createPublicKey(publicKey);
    if (
      key.asymmetricKeyType !== "ed25519" ||
      fingerprint(key) !== trusted ||
      !verify(
        null,
        Buffer.from("bay-zero-archive-v1:" + (await checksum(path))),
        key,
        Buffer.from(signature, "base64"),
      )
    )
      throw Error("untrusted archive");
    const child = Bun.spawn(
      [age, "--decrypt", "--identity", "-", resolve(path)],
      { stdin: "pipe", stdout: "pipe", stderr: "ignore" },
    );
    try {
      await child.stdin.write(identity);
      await child.stdin.end();
      await consume(child.stdout);
      if ((await child.exited) !== 0)
        throw Error("archive authentication failed");
    } finally {
      if (child.exitCode === null) child.kill();
      await child.exited;
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
