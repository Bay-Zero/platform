import { createServer } from "node:tls";
import { connect } from "node:net";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
// Test-only loopback TLS terminator forwarding the WebSocket upgrade unchanged.
export async function tlsFixture(upstream: string) {
  const root = mkdtempSync(join(tmpdir(), "bay-tls-"));
  try {
    const child = Bun.spawnSync(
      [
        "openssl",
        "req",
        "-x509",
        "-newkey",
        "ec",
        "-pkeyopt",
        "ec_paramgen_curve:prime256v1",
        "-noenc",
        "-days",
        "1",
        "-keyout",
        "key",
        "-out",
        "cert",
        "-subj",
        "/CN=localhost",
        "-addext",
        "subjectAltName=IP:127.0.0.1",
      ],
      { cwd: root },
    );
    if (child.exitCode !== 0) throw Error("test certificate setup failed");
    const cert = readFileSync(join(root, "cert")),
      key = readFileSync(join(root, "key"));
    const server = createServer({ key, cert }, (socket) => {
      const peer = connect(Number(new URL(upstream).port), "127.0.0.1");
      socket.on("error", () => peer.destroy());
      peer.on("error", () => socket.destroy());
      socket.pipe(peer).pipe(socket);
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const address = server.address();
    if (!address || typeof address === "string") throw Error();
    return {
      url: "wss://127.0.0.1:" + address.port + "/external",
      cert,
      close: () => server.close(),
    };
  } finally {
    rmSync(root, { recursive: true });
  }
}
