import {
  passwordLogin,
  verifiedLogin,
  changeLink,
  registerTestDevice,
} from "../example/App/client";
import type { Manifest, JobStatus, Notification } from "@bay-zero/contracts";
import { test, expect } from "bun:test";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, rmSync } from "node:fs";
import { generateKeyPairSync, sign, createHash } from "node:crypto";
import { buildExamples, components } from "../example/build";
import { parseManifest, record } from "@bay-zero/contracts";
import { router } from "@bay-zero/core";
import { tlsFixture } from "./tls-fixture";

test("Example builds one standalone bundle per role", async () => {
  const root = mkdtempSync(join(tmpdir(), "bay-bundle-"));
  try {
    await buildExamples(root);
    for (const role of components) {
      const dir = join(root, role);
      const m = parseManifest(await Bun.file(join(dir, "bay.json")).text());
      expect(m.kind).toBe(role.toLowerCase() as typeof m.kind);
      expect(await Bun.file(join(dir, "main.js")).exists()).toBe(true);
      if (m.frontend)
        expect(await Bun.file(join(dir, m.frontend)).exists()).toBe(true);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
test.skipIf(process.env.BAY_SYSTEMD !== "1")(
  "Example interfaces through a disposable Bay",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "bay-example-"));
    const proc = Bun.spawn([process.execPath, "packages/core/dev.ts"], {
      env: {
        PATH: process.env.PATH,
        XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR,
        BAY_DATA: root,
        BAY_ROOT: root,
        BAY_PORT: "0",
      },
      stdout: "pipe",
    });
    try {
      const url = new TextDecoder()
        .decode((await proc.stdout.getReader().read()).value)
        .match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
      if (!url) throw Error("startup");
      let session = "";
      async function post<T = unknown>(
        path: string,
        body: Record<string, unknown> = {},
      ) {
        const res = await fetch(url + path, {
          method: "POST",
          headers: session ? { Authorization: "Bearer " + session } : {},
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(20000),
        });
        if (!res.ok)
          throw Error(path + " " + (body.method ?? "") + " " + res.status);
        return (await res.json()) as T;
      }
      const login = { name: "admin", password: crypto.randomUUID() },
        client = crypto.randomUUID();
      await post("/setup", {
        ...login,
        token: await Bun.file(join(root, "setup-token")).text(),
      });
      const { attempt } = await post<{ attempt: string }>("/begin", { client });
      session = (
        await post<{ session: string }>("/complete", {
          client,
          attempt,
          ...login,
        })
      ).session;
      const dir = join(root, "bundles");
      await buildExamples(dir);
      const ids = { App: "", Service: "", Provider: "" };
      for (const role of components) {
        const { id, revision, manifest } = await post<{
          id: string;
          revision: string;
          manifest: Manifest;
        }>("/admin/stage", {
          directory: join(dir, role),
        });
        ids[role] = id;
        await post("/admin/install", {
          id,
          revision,
          grants: manifest.permissions,
        });
        await post("/admin/resources", {
          id,
          budget: {
            cpu: 0.25,
            memory: 134217728,
            tasks: 64,
            descriptors: 1024,
          },
        });
        if (role !== "App")
          await post("/admin/schema", {
            id,
            schema: await Bun.file("example/" + role + "/schema.json").json(),
          });
        if (role === "Service")
          await post("/admin/providers", {
            service: id,
            provider: ids.Provider,
            method: "example.provider.v1.echo",
          });
        await post("/admin/activate", { id });
      }
      const id = ids.App;
      const { digest, methods } = await post<{
        digest: string;
        methods: string[];
      }>("/admin/frontend/review", { id });
      await post("/admin/frontend/approve", { id, digest });
      const seen = new Set<string>();
      const call = <T = unknown>(k: string, input: object = {}) => {
        const method = "example.app.v1." + k;
        seen.add(method);
        return post<T>("/workspace/call", { id, digest, method, input });
      };
      const text = { text: "abc" };
      expect(await call("echo", text)).toBe("abc");
      expect(await call("service", text)).toBe("abc");
      expect(await call("provider", text)).toBe("abc");
      await post("/admin/settings", {
        id: ids.Service,
        patch: { prefix: "!" },
      });
      await waitFor(async () => (await call("service", text)) === "!abc");
      await post("/admin/restart", { id: ids.Service });
      expect(await call("service", text)).toBe("!abc");
      expect(await call("events")).toBe(1);
      const row = await call<{ id: string }>("insert", text);
      await call("update", { id: row.id, text: "changed" });
      expect(await call("select")).toEqual([{ id: row.id, text: "changed" }]);
      await call("remove", { id: row.id });
      await expect(
        call("update", { id: row.id, text: "missing" }),
      ).rejects.toThrow();
      expect(await call("select")).toEqual([]);
      const file = { id: (await call<{ id: string }>("upload", text)).id };
      expect((await call<{ size: number }>("metadata", file)).size).toBe(3);
      expect(await call("download", file)).toBe("abc");
      await call("deleteFile", file);
      const pending = await call<{ id: string }>("enqueue", {
        ...text,
        at: Date.now() + 60000,
        retry: true,
      });
      expect((await call<JobStatus>("cancel", pending)).state).toBe(
        "cancelled",
      );
      const job = await call<{ id: string }>("enqueue", text);
      async function waitFor(done: () => Promise<boolean>) {
        const end = Date.now() + 8000;
        while (!(await done())) {
          if (Date.now() > end) throw Error("timed out: " + [...seen].at(-1));
          await Bun.sleep(100);
        }
      }
      await waitFor(
        async () => (await call<JobStatus>("status", job)).state === "complete",
      );
      await post("/admin/providers", {
        service: "core.notifications",
        provider: ids.Provider,
        method: "notify.example.v1.deliver",
      });
      const auth = await passwordLogin(url, login.name, login.password);
      const device = await registerTestDevice(auth);
      expect(device.devices.some((d) => d.id === device.id)).toBe(true);
      const msg = await call<{ id: string }>("notify", text);
      await waitFor(
        async () =>
          (await call<Notification[]>("notifications"))[0]?.delivery[0] ===
          "complete",
      );
      await call("markRead", msg);
      expect((await call<Notification[]>("notifications"))[0]?.read).toBe(true);
      await call("telemetry");
      await call("audit");
      expect(
        (await call<{ records: unknown[] }>("history")).records,
      ).toBeArray();
      expect([...seen].sort()).toEqual(methods.sort());
      await expect(call("private")).rejects.toThrow();
      await expect(call("echo", {})).rejects.toThrow();
      const pair = generateKeyPairSync("ed25519");
      const publicKey = pair.publicKey.export({ format: "pem", type: "spki" });
      const subject = createHash("sha256")
        .update(pair.publicKey.export({ type: "spki", format: "der" }))
        .digest("hex");
      await post("/admin/settings", { id: ids.Provider, patch: { publicKey } });
      await post("/admin/verification", {
        id: ids.Provider,
        authority: "examplekey",
      });
      const change = {
        operation: "link",
        current: { authority: "password", subject: login.name },
        target: { authority: "examplekey", subject },
      };
      const proof = async (challenge: string) =>
        sign(null, Buffer.from(challenge), pair.privateKey).toString("base64");
      expect(
        await changeLink(
          auth,
          { ...change, operation: "link" },
          async () => login.password,
          proof,
        ),
      ).toContainEqual(change.target);
      const verified = await verifiedLogin(url, proof);
      expect((await verified.validate()).name).toBe(login.name);
      await verified.revoke();
      expect(
        await changeLink(
          auth,
          { ...change, operation: "unlink" },
          async () => login.password,
        ),
      ).not.toContainEqual(change.target);
      await device.revoke();
    } finally {
      proc.kill();
      await proc.exited;
      rmSync(root, { recursive: true, force: true });
    }
  },
  60000,
);

test.skipIf(!Bun.which("openssl"))(
  "Example external client uses WSS and its own credential",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "bay-example-wss-"));
    const r = router(),
      token = crypto.randomUUID(),
      method = "example.service.v1.echo";
    r.external(async (raw) =>
      raw === token
        ? {
            name: "external.fixture",
            kind: "app",
            external: true,
            user: "fixture",
            provides: new Set(),
            grants: new Set([method]),
          }
        : undefined,
    );
    r.embed(
      method,
      async (p) => (record(p) ? p.text : null),
      (p) => record(p) && typeof p.text === "string",
    );
    const proxy = await tlsFixture(r.url);
    try {
      const ca = join(root, "cert.pem");
      await Bun.write(ca, proxy.cert);
      const child = Bun.spawn(
        [
          process.execPath,
          "-e",
          `import {externalEcho} from "./example/App/client"; console.log(JSON.stringify(await externalEcho(process.env.URL,await Bun.stdin.text(),"sample")))`,
        ],
        {
          env: { URL: proxy.url, NODE_EXTRA_CA_CERTS: ca },
          stdin: "pipe",
          stdout: "pipe",
        },
      );
      child.stdin.write(token);
      child.stdin.end();
      expect(await child.exited).toBe(0);
      expect(JSON.parse(await new Response(child.stdout).text())).toBe(
        "sample",
      );
    } finally {
      proxy.close();
      await r.stop();
      rmSync(root, { recursive: true, force: true });
    }
  },
  10000,
);
