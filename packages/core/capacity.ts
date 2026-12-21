import { cpus, freemem, totalmem } from "node:os";
import { readFile } from "node:fs/promises";
import { runtimeDefaults, type Budget } from "./host";
type Sample = {
  time: number;
  cpu: number;
  idle: number;
  usage: number;
  hostMemory: number;
  memory: number;
};
export async function linuxSample(id: string): Promise<Sample> {
  if (process.platform !== "linux" || !/^[a-f0-9-]{36}$/.test(id))
    throw Error("no metrics");
  const uid = process.getuid!();
  const root =
    "/sys/fs/cgroup/user.slice/user-" +
    uid +
    ".slice/user@" +
    uid +
    ".service/app.slice/bay-zero-" +
    id +
    ".service/";
  const [stats, memory] = await Promise.all([
    readFile(root + "cpu.stat", "utf8"),
    readFile(root + "memory.current", "utf8"),
  ]);
  let cpu = 0,
    idle = 0;
  for (const { times } of cpus()) {
    idle += times.idle;
    cpu += Object.values(times).reduce((a, b) => a + b, 0);
  }
  return {
    time: performance.now(),
    cpu,
    idle,
    usage: Number(stats.match(/^usage_usec (\d+)/m)?.[1]) / 1000,
    hostMemory: 1 - freemem() / totalmem(),
    memory: Number(memory),
  };
}
export function headroom(
  sample = linuxSample,
  threshold = 0.7,
  windowMs = 30000,
) {
  const history = new Map<string, { prior: Sample; since: number }>();
  return async (id: string, budget: Budget = runtimeDefaults) => {
    try {
      const s = await sample(id),
        last = history.get(id),
        prev = last?.prior;
      const ok =
        prev &&
        s.time > prev.time &&
        s.time - prev.time <= windowMs &&
        s.cpu > prev.cpu &&
        s.usage >= prev.usage &&
        [
          s.memory / budget.memory,
          s.hostMemory,
          1 - (s.idle - prev.idle) / (s.cpu - prev.cpu),
          (s.usage - prev.usage) / (s.time - prev.time) / budget.cpu,
        ].every((v) => v >= 0 && v < threshold);
      const since = ok ? last.since : s.time;
      history.set(id, { prior: s, since });
      return !!ok && s.time - since >= windowMs;
    } catch {
      history.delete(id);
      return false;
    }
  };
}
