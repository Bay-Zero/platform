import { join } from "node:path";
import { readFile, rm } from "node:fs/promises";
import type { releases } from "./releases";
const defaults = {
  startupMs: 15000,
  shutdownMs: 5000,
  pollMs: 100,
  restartMs: 1000,
};
export function supervise(
  manager: Awaited<ReturnType<typeof releases>>,
  recovery: string,
  env: Record<string, string>,
  options: Partial<typeof defaults> = {},
) {
  const l = { ...defaults, ...options };
  if (!Object.values(l).every((n) => Number.isSafeInteger(n) && n > 0))
    throw Error("bad timing");
  const { NOTIFY_SOCKET, ...platformEnv } = env;
  let announced = false;
  let child: Bun.Subprocess | undefined,
    stopping = false;
  async function terminate() {
    const proc = child;
    if (!proc) return;
    proc.kill("SIGTERM");
    const timer = setTimeout(() => proc.kill("SIGKILL"), l.shutdownMs);
    try {
      await proc.exited;
    } finally {
      clearTimeout(timer);
    }
  }
  async function start(path: string, safe: boolean, revision: string) {
    if (stopping) return false;
    const ready = join(recovery, "ready-" + crypto.randomUUID());
    const proc = Bun.spawn([path], {
      env: {
        ...platformEnv,
        BAY_RELEASE: revision,
        BAY_SAFE_MODE: safe ? "1" : "0",
        BAY_READY: ready,
      },
      stdout: "inherit",
      stderr: "inherit",
    });
    child = proc;
    const end = performance.now() + l.startupMs;
    try {
      while (
        !stopping &&
        performance.now() < end &&
        proc.exitCode === null &&
        proc.signalCode === null
      ) {
        if (
          (await readFile(ready, "utf8").catch(() => "")) === String(proc.pid)
        )
          return true;
        await Bun.sleep(l.pollMs);
      }
      await terminate();
      return false;
    } finally {
      await rm(ready, { force: true });
    }
  }
  return {
    async run() {
      while (!stopping) {
        try {
          await manager.boot(start);
          if (NOTIFY_SOCKET && !announced && !stopping) {
            const status = await Bun.spawn(["systemd-notify", "--ready"], {
              env,
            }).exited;
            if (status !== 0) throw Error("service readiness failed");
            announced = true;
          }
          await child?.exited;
        } catch {
          await terminate();
          if (!stopping) console.error("Platform unavailable");
        }
        if (!stopping) await Bun.sleep(l.restartMs);
      }
    },
    async stop() {
      stopping = true;
      await terminate();
    },
  };
}
