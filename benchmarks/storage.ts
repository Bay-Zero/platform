import { bootstrap, router } from "@bay-zero/core";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, rmSync } from "node:fs";
const r = router(),
  dir = mkdtempSync(join(tmpdir(), "bay-bench-"));
try {
  for (const perConnection of [1, 2, 4, 8]) {
    const { db, close } = await bootstrap(r, join(dir, "db"), {
      perConnection,
    });
    try {
      const name = "demo.items",
        p = {
          connection: "c",
          actor: "u",
          delegation: "",
          shared: new Set<string>(),
          grants: new Set([name + ":select"]),
        };
      await db.migrate({
        name,
        version: 1,
        scope: "user",
        columns: { id: { type: "text" } },
      });
      const samples: number[] = [],
        start = performance.now();
      await Promise.all(
        Array.from({ length: perConnection }, async () => {
          for (let i = 0; i < 256 / perConnection; i++) {
            const before = performance.now(),
              h = await db.begin(p);
            await db.query(p, { table: name, action: "select" }, h);
            await db.finish(p, h, true);
            samples.push(performance.now() - before);
          }
        }),
      );
      console.log({
        perConnection,
        tps: Math.round(256000 / (performance.now() - start)),
        p95: samples.sort((a, b) => a - b)[243]!.toFixed(2),
      });
    } finally {
      await close();
    }
  }
} finally {
  await r.stop();
  rmSync(dir, { recursive: true });
}
