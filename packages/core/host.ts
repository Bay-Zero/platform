import { availableParallelism, totalmem } from "node:os";
import { readFileSync } from "node:fs";
export const runtimeDefaults = {
  cpu: 1,
  memory: 256 * 1024 ** 2,
  tasks: 64,
  descriptors: 1024,
};
export type Budget = typeof runtimeDefaults & {
  swap?: number;
  ioWeight?: number;
};
export function validateBudget(b: Budget) {
  if (
    !Number.isFinite(b.cpu) ||
    b.cpu <= 0 ||
    ![b.memory, b.tasks, b.descriptors].every(
      (v) => Number.isSafeInteger(v) && v > 0,
    ) ||
    (b.swap !== undefined && (!Number.isSafeInteger(b.swap) || b.swap < 0)) ||
    (b.ioWeight !== undefined &&
      (!Number.isSafeInteger(b.ioWeight) ||
        b.ioWeight < 1 ||
        b.ioWeight > 10000))
  )
    throw Error("invalid limits");
}
export function hostBudget(
  reserve = 0.4,
  host = { cpu: availableParallelism(), memory: totalmem() },
) {
  if (!(reserve >= 0 && reserve < 1)) throw Error("invalid reserve");
  const allocations = new Map<string, Budget>();
  return {
    reserve(id: string, budget: Budget) {
      validateBudget(budget);
      if (allocations.has(id)) throw Error("invalid allocation");
      for (const k of ["cpu", "memory"] as const) {
        const requested = [...allocations.values()].reduce(
          (sum, b) => sum + b[k],
          budget[k],
        );
        if (requested > host[k] * (1 - reserve))
          throw Error("insufficient " + k);
      }
      allocations.set(id, { ...budget });
      return () => allocations.delete(id);
    },
  };
}
function unit(id: string) {
  if (!/^[a-zA-Z0-9-]+$/.test(id)) throw Error("invalid unit");
  return "bay-zero-" + id + ".service";
}
export function launch(
  id: string,
  cwd: string,
  argv: string[],
  budget: Budget,
  environment: Record<string, string> = {},
) {
  if (process.platform !== "linux")
    throw Error("systemd resource controls require Linux");
  validateBudget(budget);
  if (!argv.length) throw Error("invalid launch");
  const properties = [
    "CPUQuota=" + Math.ceil(budget.cpu * 100) + "%",
    "MemoryMax=" + budget.memory,
    "TasksMax=" + budget.tasks,
    "LimitNOFILE=" + budget.descriptors,
    "KillMode=control-group",
    "NoNewPrivileges=yes",
  ];
  if (budget.swap !== undefined)
    properties.push("MemorySwapMax=" + budget.swap);
  if (budget.ioWeight !== undefined) {
    const delegated = readFileSync(
      "/sys/fs/cgroup/user.slice/user-" +
        process.getuid!() +
        ".slice/user@" +
        process.getuid!() +
        ".service/cgroup.controllers",
      "utf8",
    );
    if (!delegated.split(/\s/).includes("io"))
      throw Error("I/O control unavailable");
    properties.push("IOWeight=" + budget.ioWeight);
  }
  return Bun.spawn(
    [
      "systemd-run",
      "--user",
      "--pipe",
      "--collect",
      "--wait",
      "--quiet",
      "--unit=" + unit(id),
      "--working-directory=" + cwd,
      ...properties.map((p) => "--property=" + p),
      ...Object.entries(environment).map(([k, v]) => "--setenv=" + k + "=" + v),
      "--",
      ...argv,
    ],
    { stdin: "pipe", stdout: "pipe", stderr: "pipe" },
  );
}
export async function stopUnit(id: string) {
  const child = Bun.spawn(["systemctl", "--user", "stop", unit(id)], {
    stdout: "ignore",
    stderr: "ignore",
  });
  return (await child.exited) === 0;
}
