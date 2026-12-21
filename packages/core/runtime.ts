import { bunExecutable } from "./executable";
import { join } from "node:path";
import { rm } from "node:fs/promises";
import type { router } from "./index";
import { startupOrder, type Installation, type registry } from "./registry";
import { hostBudget, launch, runtimeDefaults, stopUnit } from "./host";

const defaults = {
  startupMs: 15000,
  restarts: 3,
  backoffMs: 500,
  healthMs: 1000,
};
export function manager(
  root: string,
  r: ReturnType<typeof router>,
  records: Awaited<ReturnType<typeof registry>>,
  configured: (item: Installation) => Promise<boolean>,
  options: Partial<typeof defaults> = {},
  host = hostBudget(),
  resolve?: import("./providers").Selector,
) {
  const policy = { ...defaults, ...options };
  const running = new Map<
    string,
    {
      token: string;
      release: () => void;
      child: ReturnType<typeof launch>;
      monitor?: Timer;
    }
  >();
  const retries = new Map<string, Timer>();
  const state = new Map<
    string,
    "starting" | "running" | "failed" | "stopped"
  >();
  const path = (item: Installation) => {
    if (!/^[a-f0-9-]{36}$/.test(item.id)) throw Error("invalid installation");
    return join(root, "deployments", item.manifest.kind + "s", item.id);
  };
  function release(id: string) {
    const live = running.get(id);
    if (!live) return;
    running.delete(id);
    clearInterval(live.monitor);
    r.revoke(live.token);
    live.release();
  }
  async function stop(id: string) {
    clearTimeout(retries.get(id));
    retries.delete(id);
    const live = running.get(id);
    if (live) {
      state.set(id, "stopped");
      r.revoke(live.token);
      await stopUnit(id);
      await live.child.exited;
      release(id);
    }
    state.set(id, "stopped");
  }
  async function start(item: Installation, attempt = 0) {
    const { id, manifest } = item;
    if (!item.active || running.has(id)) return;
    if (!(await configured(item))) throw Error("configuration incomplete");
    const cwd = path(item),
      budget = item.budget ?? runtimeDefaults;
    const free = host.reserve(id, budget);
    const token = r.issue({
      name: id,
      kind: manifest.kind,
      namespace: manifest.id,
      version: manifest.version,
      provides: new Set(manifest.capabilities),
      grants: new Set(item.grants),
    });
    state.set(id, "starting");
    try {
      const child = launch(
        id,
        cwd,
        manifest.start.map((v, i) => (!i && v === "bun" ? bunExecutable() : v)),
        budget,
      );
      running.set(id, { token, release: free, child });
      child.stdin.write(
        JSON.stringify({
          token,
          url: r.url,
          installation: id,
          namespace: "i" + id.replaceAll("-", ""),
        }),
      );
      child.stdin.end();
      void child.stdout.pipeTo(new WritableStream()).catch(() => {});
      void child.stderr.pipeTo(new WritableStream()).catch(() => {});
      void child.exited.then(() => {
        if (running.get(id)?.child !== child) return;
        release(id);
        if (state.get(id) === "stopped") return;
        state.set(id, "failed");
        if (attempt < policy.restarts)
          retries.set(
            id,
            setTimeout(
              () => {
                retries.delete(id);
                void start(item, attempt + 1).catch(() =>
                  state.set(id, "failed"),
                );
              },
              policy.backoffMs * 2 ** attempt,
            ),
          );
      });
      const deadline = performance.now() + policy.startupMs;
      while (!r.registered(id)) {
        if (child.exitCode !== null) throw Error("runtime exited");
        if (performance.now() > deadline) {
          await stopUnit(id);
          throw Error("runtime startup timeout");
        }
        await Bun.sleep(10);
      }
      const live = running.get(id);
      if (!live || live.child !== child) throw Error("runtime lost");
      state.set(id, "running");
      live.monitor = setInterval(() => {
        if (!r.registered(id)) void stopUnit(id);
      }, policy.healthMs);
    } catch (e) {
      if (!running.has(id)) {
        free();
        r.revoke(token);
      }
      throw e;
    }
  }
  async function order(all: Installation[]) {
    const selected = new Map<string, Installation>();
    const providers = all.filter((i) => i.manifest.kind === "provider");
    if (resolve)
      for (const item of all.filter((i) => i.active)) {
        for (const method of Object.keys(item.manifest.dependencies)) {
          if (!providers.some((i) => i.manifest.capabilities.includes(method)))
            continue;
          const id = await resolve(item.id, method);
          const target = providers.find(
            (i) =>
              i.active &&
              i.id === id &&
              i.manifest.capabilities.includes(method),
          );
          if (!target) throw Error("selected Provider unavailable");
          selected.set(JSON.stringify([item.id, method]), target);
        }
      }
    return startupOrder(all, selected);
  }
  async function find(id: string) {
    const item = (await records.list()).find((item) => item.id === id);
    if (!item) throw Error("not installed");
    return item;
  }
  return {
    status: (id: string) => state.get(id) ?? "stopped",
    async activate(id: string) {
      const all = await records.list(),
        item = all.find((i) => i.id === id);
      if (!item) throw Error("not installed");
      item.active = true;
      const ordered = await order(all);
      if (!(await configured(item))) throw Error("configuration incomplete");
      await records.save(item);
      for (const target of ordered) await start(target);
    },
    async deactivate(id: string) {
      await records.save({ ...(await find(id)), active: false });
      await stop(id);
    },
    async restart(id: string) {
      const item = await find(id);
      await stop(id);
      await start(item);
    },
    async uninstall(id: string) {
      const item = await find(id);
      await records.save({ ...item, active: false });
      await stop(id);
      await rm(path(item), { recursive: true, force: true });
      await records.remove(id);
    },
    async reconcile() {
      const all = await records.list();
      for (const item of all) {
        path(item);
        await stopUnit(item.id);
      }
      let ordered: Installation[];
      try {
        ordered = await order(all);
      } catch {
        // A broken optional dependency must not prevent administrators from repairing the Bay.
        for (const item of all) if (item.active) state.set(item.id, "failed");
        return;
      }
      for (const item of ordered)
        try {
          await start(item);
        } catch {
          state.set(item.id, "failed");
        }
    },
    async close() {
      for (const id of new Set([...running.keys(), ...retries.keys()]))
        await stop(id);
    },
  };
}
