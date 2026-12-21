import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
if (process.platform !== "linux") throw Error("Linux /proc required");
const seconds = Number(process.env.BAY_LOAD_SECONDS ?? 0);
if (!Number.isSafeInteger(seconds) || seconds < 0)
  throw Error("Invalid load duration");
const dir = mkdtempSync(join(tmpdir(), "bay-workspace-"));
const proc = Bun.spawn([process.execPath, "packages/core/dev.ts"], {
  env: { PATH: process.env.PATH, BAY_DATA: dir, BAY_PORT: "0" },
  stdout: "pipe",
});
function memory(pid: number): number {
  const root = "/proc/" + pid;
  const children = readFileSync(
    root + "/task/" + pid + "/children",
    "utf8",
  ).trim();
  const kib = Number(
    readFileSync(root + "/smaps_rollup", "utf8").match(/^Pss:\s+(\d+)/m)?.[1],
  );
  return (
    kib +
    (children
      ? children.split(/\s+/).reduce((sum, id) => sum + memory(Number(id)), 0)
      : 0)
  );
}
try {
  const output = await proc.stdout.getReader().read();
  const url = new TextDecoder()
    .decode(output.value)
    .match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
  if (!url) throw Error("startup failed");
  let session = "";
  async function post(path: string, body: object) {
    const response = await fetch(url + path, {
      method: "POST",
      body: JSON.stringify(body),
      headers: session ? { authorization: "Bearer " + session } : {},
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) throw Error(path + " " + response.status);
    return response.json();
  }
  const account = { name: "admin", password: crypto.randomUUID() },
    client = crypto.randomUUID();
  await post("/setup", {
    ...account,
    token: readFileSync(join(dir, "setup-token"), "utf8"),
  });
  const { attempt } = (await post("/begin", { client })) as { attempt: string };
  session = (
    (await post("/complete", { client, attempt, ...account })) as {
      session: string;
    }
  ).session;
  await Bun.sleep(2000);
  console.log("idle process tree PSS KiB", memory(proc.pid));
  const end = performance.now() + seconds * 1000;
  let total = 0,
    peak = 0,
    worst = 0;
  do {
    for (const concurrency of seconds ? [8] : [1, 4, 8]) {
      const samples: number[] = [];
      const start = performance.now();
      let mid = 0;
      await Promise.all(
        Array.from({ length: concurrency }, async () => {
          for (let i = 0; i < 256 / concurrency; i++) {
            const before = performance.now();
            const result = await post("/workspace/list", {});
            if (!Array.isArray(result) || result.length)
              throw Error("unexpected workspace");
            samples.push(performance.now() - before);
            if (samples.length === 128) mid = memory(proc.pid);
          }
        }),
      );
      samples.sort((a, b) => a - b);
      total += samples.length;
      peak = Math.max(peak, mid);
      worst = Math.max(worst, samples[Math.ceil(samples.length * 0.95) - 1]!);
      if (!seconds)
        console.log({
          concurrency,
          count: samples.length,
          ms: Math.round(performance.now() - start),
          p95Ms: samples[Math.ceil(samples.length * 0.95) - 1],
          midPssKiB: mid,
        });
    }
  } while (performance.now() < end);
  if (seconds) {
    console.log({
      seconds,
      total,
      peakSampledPssKiB: peak,
      worstBatchP95Ms: worst,
    });
    await Bun.sleep(5000);
    console.log("after 5s idle PSS KiB", memory(proc.pid));
  }
} finally {
  proc.kill();
  await proc.exited;
  rmSync(dir, { recursive: true, force: true });
}
