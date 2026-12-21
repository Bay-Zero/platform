import { join, resolve } from "node:path";
import { mkdir, writeFile, readFile, rename, rm } from "node:fs/promises";
import { hostRestore } from "./restore";
const root = resolve(process.env.BAY_ROOT ?? "/opt/bay-zero");
const host = hostRestore(root, process.env.BAY_RELEASE ?? "development");
const action = process.argv[2];
try {
  if (action === "issue") {
    const dir = join(root, "recovery");
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const token = await host.issue();
    const tmp = join(dir, crypto.randomUUID());
    await writeFile(tmp, token, { mode: 0o600, flag: "wx" });
    await rename(tmp, join(dir, "restore-token"));
  } else if (action === "stage") {
    const [archive, trusted] = process.argv.slice(3);
    if (!archive || !trusted) throw Error();
    const token = await readFile(
      join(root, "recovery", "restore-token"),
      "utf8",
    );
    const identity = await Bun.stdin.bytes();
    try {
      console.log(await host.stage(token, { archive, trusted, identity }));
    } finally {
      identity.fill(0);
      await rm(join(root, "recovery", "restore-token"), { force: true });
    }
  } else if (action === "activate" && process.argv[3])
    await host.activate(process.argv[3]);
  else throw Error();
} catch {
  console.error("Recovery command failed");
  process.exitCode = 1;
}
