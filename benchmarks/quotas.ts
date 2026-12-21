import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { router, bootstrap } from "@bay-zero/core";
import { temporaryPostgres } from "../tests/postgres-fixture";
const pg = process.env.BAY_PG_BIN
  ? await temporaryPostgres(process.env.BAY_PG_BIN)
  : undefined;
const root = mkdtempSync(join(tmpdir(), "bay-bench-"));
try {
  for (const kind of pg ? ["sqlite", "postgres"] : ["sqlite"]) {
    const r = router();
    const { db, close } = await bootstrap(
      r,
      kind === "sqlite" ? join(root, "db") : await pg!.database(),
    );
    try {
      for (const metered of [false, true]) {
        const name = "bench." + (metered ? "metered" : "baseline");
        await db.migrate({
          name,
          scope: "user",
          version: 1,
          columns: { id: { type: "text" }, value: { type: "text" } },
          ...(metered && { installation: "bench" }),
        });
        if (metered) await db.setQuota("bench", 1024 ** 2, 1024 ** 2);
        const p = {
          connection: "c",
          actor: "u",
          delegation: "",
          grants: new Set([name + ":insert"]),
          shared: new Set<string>(),
        };
        const start = performance.now();
        for (let n = 0; n < 200; n++)
          await db.query(p, {
            table: name,
            action: "insert",
            values: { id: String(n), value: "x".repeat(256) },
          });
        console.log({
          kind,
          metered,
          rowsPerSecond: Math.round(200000 / (performance.now() - start)),
          bytes: await db.usage("bench"),
        });
      }
    } finally {
      await close();
      await r.stop();
    }
  }
} finally {
  pg?.stop();
  rmSync(root, { recursive: true });
}
