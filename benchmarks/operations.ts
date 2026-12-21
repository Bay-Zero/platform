import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, rmSync } from "node:fs";
import { router, bootstrap } from "@bay-zero/core";
import { auditService } from "../packages/core/audit";
import { telemetry } from "../packages/core/telemetry";
import { connect } from "@bay-zero/sdk";
const root = mkdtempSync(join(tmpdir(), "bay-ops-")),
  r = router(),
  db = await bootstrap(r, join(root, "db"));
const a = await auditService(r, db.db, { rate: 1024 }),
  t = await telemetry(r, db.db, { rate: 1024 });
const write = "bay.audit.v1.record",
  metric = "bay.operations.v1.submit";
const c = connect(
  r.url,
  r.issue({
    name: "bench",
    grants: new Set([write, metric]),
    provides: new Set(),
  }),
);
try {
  while (!c.ready) await Bun.sleep(5);
  for (const m of [write, metric]) {
    const start = performance.now();
    for (let n = 0; n < 256; n++)
      await c.call(
        m,
        m === write
          ? { action: "bench.write", outcome: "success" }
          : { kind: "counter", name: "bench.requests", value: 1 },
      );
    while (t.stats().queued) await t.flush();
    console.log({
      method: m,
      ms: Math.round(performance.now() - start),
      ...t.stats(),
    });
  }
} finally {
  c.close();
  a.close();
  await t.close();
  await db.close();
  await r.stop();
  rmSync(root, { recursive: true, force: true });
}
