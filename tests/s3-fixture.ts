import { mkdirSync } from "node:fs";
import { join } from "node:path";
export async function temporaryS3(root: string, cleanup: Array<() => unknown>) {
  mkdirSync(join(root, "bucket"), { recursive: true });
  const listener = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: { data() {} },
  });
  const port = listener.port;
  listener.stop(true);
  const endpoint = "http://127.0.0.1:" + port;
  const child = Bun.spawn([
    process.env.BAY_S3_BIN!,
    "-d",
    root,
    "-a",
    "127.0.0.1",
    "-p",
    String(port),
    "-s",
    "--no-vhost-buckets",
  ]);
  cleanup.push(async () => {
    child.kill();
    await child.exited;
  });

  for (let i = 0; i < 100 && child.exitCode === null; i++) {
    const response = await fetch(endpoint, {
      signal: AbortSignal.timeout(1000),
    }).catch(() => null);
    if (response) {
      await response.body?.cancel();
      return {
        endpoint,
        bucket: "bucket",
        region: "us-east-1",
        accessKeyId: "S3RVER",
        secretAccessKey: "S3RVER",
      };
    }
    await Bun.sleep(20);
  }
  throw Error("S3 fixture failed to start");
}
