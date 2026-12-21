import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, rmSync } from "node:fs";
import { router, bootstrap } from "@bay-zero/core";
import { scheduler } from "../packages/core/scheduler";
const root = mkdtempSync(join(tmpdir(), "bay-job-")),
  r = router();
const db = await bootstrap(r, join(root, "db"));
try {
  for (const parallel of [1, 2, 4]) {
    let count = 0;
    const queue = await scheduler(
      db.db,
      {
        async check() {
          return "ready";
        },
        async run() {
          await Bun.sleep(5);
          count++;
        },
      },
      { parallel, pollMs: 60000 },
    );
    try {
      const ids: string[] = [];
      const start = performance.now();
      for (let n = 0; n < 64; n++)
        ids.push(
          (
            await queue.add({ origin: "bench" }, "worker" + (n % 8), {
              method: "bench.v1.task",
              args: { n },
            })
          ).id,
        );
      const queued = performance.now();
      while (count < 64) {
        await queue.tick();
        await queue.drain();
      }
      const elapsed = performance.now() - queued;
      for (const id of ids)
        if ((await queue.get(id)).state !== "complete")
          throw Error("unrecorded");
      console.log({
        parallel,
        enqueue: Math.round(queued - start),
        run: Math.round(elapsed),
        count,
      });
    } finally {
      await queue.close();
    }
  }
} finally {
  await db.close();
  await r.stop();
  rmSync(root, { recursive: true, force: true });
}
