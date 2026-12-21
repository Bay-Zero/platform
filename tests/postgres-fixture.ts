import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { randomBytes } from "node:crypto";
export async function temporaryPostgres(bin: string) {
  const root = mkdtempSync(join(tmpdir(), "bay-pg-"));
  const data = join(root, "data"),
    pw = join(root, "pw");
  const password = randomBytes(32).toString("hex");
  writeFileSync(pw, password, { mode: 0o600 });
  const run = (cmd: string, ...args: string[]) => {
    const res = Bun.spawnSync([join(bin, cmd), ...args]);
    if (res.exitCode !== 0)
      throw Error(res.stderr.toString() + res.stdout.toString());
  };
  const listener = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: { data() {} },
  });
  const port = listener.port;
  listener.stop();
  try {
    run(
      "initdb",
      "-D",
      data,
      "-U",
      "bay",
      "--no-locale",
      "--encoding=UTF8",
      "-A",
      "scram-sha-256",
      "--pwfile=" + pw,
    );
    run(
      "pg_ctl",
      "-D",
      data,
      "-l",
      join(root, "pg.log"),
      "-o",
      "-p " + port + " -h 127.0.0.1 -k " + root + " -c jit=off",
      "-w",
      "start",
    );
  } catch (e) {
    rmSync(root, { recursive: true });
    throw e;
  }
  const base = "postgres://bay:" + password + "@127.0.0.1:" + port + "/";
  let n = 0;
  return {
    async database() {
      const name = "test" + ++n;
      const admin = new Bun.SQL(base + "postgres");
      try {
        await admin.unsafe("CREATE DATABASE " + name);
      } finally {
        await admin.close();
      }
      return base + name;
    },
    stop() {
      run("pg_ctl", "-D", data, "-m", "fast", "-w", "stop");
      rmSync(root, { recursive: true });
    },
  };
}
