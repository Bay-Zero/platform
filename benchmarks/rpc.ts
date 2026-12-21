import { router } from "@bay-zero/core";
import { connect } from "@bay-zero/sdk";
import { defaults } from "@bay-zero/contracts";
const method = "bench.v1.echo";
const r = router();
const worker = connect(
  r.url,
  r.issue({ name: "worker", grants: new Set(), provides: new Set([method]) }),
  { [method]: async (x) => x },
);
const client = connect(
  r.url,
  r.issue({ name: "caller", grants: new Set([method]), provides: new Set() }),
);
try {
  const deadline = performance.now() + 5000;
  while (!worker.ready || !client.ready) {
    if (performance.now() > deadline) throw Error("startup");
    await Bun.sleep(5);
  }
  for (const [bytes, parallel] of [
    [128, 1],
    [128, defaults.pending],
    [65536, 16],
    [defaults.messageBytes - 1024, 1],
  ] as const) {
    const data = "a".repeat(bytes),
      count = bytes > 128 ? 32 : 1024;
    const start = performance.now();
    await Promise.all(
      Array.from({ length: parallel }, async () => {
        for (let i = 0; i < count / parallel; i++)
          await client.call(method, { data });
      }),
    );
    console.log({
      bytes,
      parallel,
      callsPerSecond: Math.round((1000 * count) / (performance.now() - start)),
      rssMiB: Math.round(process.memoryUsage.rss() / 1048576),
    });
  }
} finally {
  client.close();
  worker.close();
  await r.stop();
}
