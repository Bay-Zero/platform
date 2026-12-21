import { router, objectProvider, credential } from "@bay-zero/core";
import { join } from "node:path";
import {
  mkdtempSync,
  rmSync,
  readFileSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { transfer } from "@bay-zero/sdk";
const root = mkdtempSync(join(tmpdir(), "bay-bench-")),
  r = router();
const provider = await objectProvider(r, { root });
try {
  const path = join(root, "source");
  writeFileSync(path, "");
  for (const mb of [8, 64, 256]) {
    const size = mb * 1024 ** 2,
      id = crypto.randomUUID();
    truncateSync(path, size);
    const rss = () =>
      Number(
        readFileSync("/proc/" + provider.pid + "/status", "utf8").match(
          /VmHWM:\s+(\d+)/,
        )?.[1],
      ) / 1024;
    const start = performance.now(),
      before = rss();
    for (const method of ["PUT", "GET"] as const) {
      const token = credential(),
        expires = Date.now() + 60000;
      const { url } = await provider.execute({
        op: "prepare",
        id,
        size,
        method,
        token,
        expires,
      });
      const response = await transfer(
        { id, size, token, url: url!, expires },
        method === "PUT" ? Bun.file(path) : undefined,
      );
      if (method === "GET") {
        let n = 0;
        for await (const chunk of response.body!) n += chunk.byteLength;
        if (n !== size) throw Error("incomplete");
      }
    }
    console.log({
      mb,
      ms: Math.round(performance.now() - start),
      before,
      peak: rss(),
    });
    await provider.execute({ op: "delete", id });
  }
} finally {
  await provider.close();
  await r.stop();
  rmSync(root, { recursive: true, force: true });
}
