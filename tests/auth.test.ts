import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, rmSync } from "node:fs";
import {
  router,
  bootstrap,
  passwordProvider,
  identity,
  credential,
  verifier,
  localApi,
} from "@bay-zero/core";
const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const fn of cleanup.reverse()) await fn();
  cleanup.length = 0;
});
const secret = "test password " + credential();
async function setup() {
  const dir = mkdtempSync(join(tmpdir(), "bay-auth-"));
  cleanup.push(() => rmSync(dir, { recursive: true }));
  const r = router();
  cleanup.push(() => r.stop());
  const b = await bootstrap(r, join(dir, "bay.db"));
  cleanup.push(b.close);
  const provider = await passwordProvider(r, { memoryCost: 8192, timeCost: 1 });
  cleanup.push(provider.close);
  let time = Date.now(),
    fail = false;
  const token = credential();
  const auth = await identity(
    {
      ...b.db,
      query: async (p, q, h) => {
        if (fail && q.table === "audit.records")
          throw Error("audit unavailable");
        return b.db.query(p, q, h);
      },
    },
    provider.client,
    verifier(token),
    {},
    () => time,
  );
  const login = async (name = "admin") =>
    auth.complete("local", await auth.begin("local"), name, secret);
  return {
    auth,
    r,
    db: b.db,
    login,
    token,
    provider,
    tick: (n: number) => (time += n),
    fault: (v: boolean) => (fail = v),
  };
}
test("setup once, failed proof, client binding, expiry and outage", async () => {
  const { auth, login, token, provider, tick } = await setup();
  await expect(auth.setup("bad", "admin", secret)).rejects.toThrow("denied");
  const admin = await auth.setup(token, "admin", secret);
  await expect(auth.setup(token, "admin", secret)).rejects.toThrow("denied");
  const id = await auth.begin("a");
  await expect(auth.complete("b", id, "admin", secret)).rejects.toThrow(
    "denied",
  );
  await expect(auth.complete("a", id, "admin", secret)).rejects.toThrow(
    "denied",
  );
  const expired = await auth.begin("a");
  tick(130000);
  await expect(auth.complete("a", expired, "admin", secret)).rejects.toThrow(
    "denied",
  );
  await expect(
    auth.complete("a", await auth.begin("a"), "admin", secret + "x"),
  ).rejects.toThrow("denied");
  const session = await login();
  await provider.close();
  expect(await auth.validate(session)).toEqual(admin);
  await expect(login()).rejects.toThrow();
  tick(8 * 86400000);
  await expect(auth.validate(session)).rejects.toThrow("denied");
});
test("audit failure rolls back provisioning and session issuance", async () => {
  const { auth, login, token, fault } = await setup();
  fault(true);
  await expect(auth.setup(token, "admin", secret)).rejects.toThrow(
    "audit unavailable",
  );
  fault(false);
  await auth.setup(token, "admin", secret);
  fault(true);
  await expect(login()).rejects.toThrow("audit unavailable");
  fault(false);
  expect((await auth.validate(await login())).role).toBe("Admin");
});
test("local sign-in API, active socket revocation and account disablement", async () => {
  const { auth, login, token } = await setup();
  const api = localApi(auth);
  cleanup.push(api.close);
  async function post(path: string, body: object, session = "") {
    const res = await fetch(api.url + path, {
      method: "POST",
      body: JSON.stringify(body),
      headers: { authorization: "Bearer " + session },
    });
    expect(res.status).toBe(200);
    return (await res.json()) as Record<string, string>;
  }
  await post("/setup", { token, name: "admin", password: secret });
  const client = credential(),
    { attempt } = await post("/begin", { client });
  const { session } = await post("/complete", {
    client,
    attempt,
    name: "admin",
    password: secret,
  });
  const user = await auth.create(session!, "member", secret);
  const active = await login("member");
  await expect(auth.create(active, "other", secret)).rejects.toThrow("denied");
  const ws = new WebSocket(api.url.replace("http", "ws") + "/session", {
    headers: { Authorization: "Bearer " + active },
  });
  cleanup.push(() => ws.close());
  await new Promise<void>((resolve, reject) => {
    ws.onopen = () => resolve();
    ws.onerror = () => reject(Error("socket"));
  });
  await auth.disable(session!, user.id);
  while (ws.readyState !== 3) await Bun.sleep(5);
  await expect(auth.validate(active)).rejects.toThrow("denied");
  await expect(login("member")).rejects.toThrow("denied");
  await auth.revoke(session!);
  await expect(auth.validate(session!)).rejects.toThrow("denied");
});
import { externalApps } from "../packages/core/external";
import { connect } from "@bay-zero/sdk";
test("external enrollment requires allowlist, explicit user grant, consent and active credentials", async () => {
  const { auth, login, token, r, db } = await setup();
  const account = await auth.setup(token, "admin", secret);
  const session = await login();
  const external = await externalApps(r, db, auth);
  cleanup.push(external.close);
  const method = "test.v1.who";
  r.embed(
    method,
    async (_, ctx) => ctx.user,
    (input) => !Array.isArray(input) && typeof input.user === "string",
  );
  const send = (path: string, body: Record<string, unknown>) =>
    external.handle("/external/" + path, body, session);
  const request = { name: "ext.demo", grants: [method] };
  await expect(send("approve", request)).rejects.toThrow("denied");
  await expect(
    send("policy", { grants: ["bay.admin.v1.install"] }),
  ).rejects.toThrow("denied");
  await send("policy", { grants: [method] });
  await expect(send("approve", request)).rejects.toThrow("denied");
  await send("policy", { user: account.id, grants: [method] });
  const approved = await send("approve", request);
  const result = await send("exchange", approved);
  await expect(send("exchange", approved)).rejects.toThrow("denied");
  const client = connect(r.url + "/external", result.token!);
  cleanup.push(() => client.close());
  while (!client.ready) await Bun.sleep(5);
  await expect(client.call(method, {})).rejects.toThrow();
  expect(await client.call(method, { user: "spoof" })).toBe(account.id);
  await send("policy", { user: account.id, grants: [] });
  while (client.ready) await Bun.sleep(5);
  await send("revoke", { id: result.id });
  await send("policy", { user: account.id, grants: [method] });
  await Bun.sleep(200);
  expect(client.ready).toBeFalse();
});
test("device rotation and revocation are independent per device", async () => {
  const { auth, login, token } = await setup();
  await auth.setup(token, "admin", secret);
  const a = await login(),
    b = await login();
  const first = await auth.registerDevice(a, "phone");
  await auth.registerDevice(b, "laptop");
  const list = await auth.devices(a);
  expect(list).toHaveLength(2);
  expect(Object.keys(list[0]!).sort()).toEqual(["id", "issued", "name"]);
  await auth.renewDevice(a, first.id, first.token);
  await expect(auth.renewDevice(a, first.id, first.token)).rejects.toThrow(
    "denied",
  );
  await auth.revokeDevice(b, first.id);
  await expect(auth.validate(a)).rejects.toThrow("denied");
  expect(await auth.devices(b)).toHaveLength(1);
});
test("configured browser boundary returns only an HttpOnly cookie and rejects other origins", async () => {
  const { auth, token } = await setup();
  await auth.setup(token, "admin", secret);
  const origin = "https://bay.example";
  const api = localApi(auth, { port: 0, maxBody: 16384, origin });
  cleanup.push(api.close);
  const headers = { origin, "x-forwarded-proto": "https" };
  const res = await fetch(api.url + "/complete", {
    method: "POST",
    headers,
    body: JSON.stringify({
      name: "admin",
      password: secret,
      client: "test",
      attempt: await auth.begin("test"),
    }),
  });
  expect(await res.json()).toEqual({});
  const cookie = res.headers.get("set-cookie")!;
  expect(cookie.includes("Secure; HttpOnly; SameSite=Strict")).toBeTrue();
  const session = (o: string) =>
    fetch(api.url + "/session", {
      headers: { ...headers, origin: o, cookie: cookie.split(";")[0]! },
    });
  expect((await session(origin)).status).toBe(200);
  expect((await session("https://untrusted.example")).status).toBe(403);
});
import { tlsFixture } from "./tls-fixture";
test.skipIf(!Bun.which("openssl"))(
  "external App WSS handshake through a loopback TLS terminator",
  async () => {
    const { auth, login, token, r, db } = await setup();
    const account = await auth.setup(token, "admin", secret);
    const session = await login();
    const external = await externalApps(r, db, auth);
    cleanup.push(external.close);
    const grants = ["demo.v1.ping"];
    await external.handle("/external/policy", { grants }, session);
    await external.handle(
      "/external/policy",
      { grants, user: account.id },
      session,
    );
    const approval = await external.handle(
      "/external/approve",
      { name: "ext.demo", grants },
      session,
    );
    const app = await external.handle("/external/exchange", approval, "");
    const proxy = await tlsFixture(r.url);
    cleanup.push(proxy.close);
    const ws = new WebSocket(proxy.url, {
      headers: { Authorization: "Bearer " + app.token },
      tls: { ca: proxy.cert },
    });
    cleanup.push(() => ws.close());
    const result = await new Promise<boolean>((resolve, reject) => {
      ws.onopen = () =>
        ws.send(
          JSON.stringify({
            jsonrpc: "2.0",
            method: "bay.rpc.v1.register",
            id: 1,
            params: { methods: [] },
          }),
        );
      ws.onmessage = (e) => resolve(JSON.parse(e.data).result);
      ws.onerror = () => reject(Error("WSS connection failed"));
    });
    expect(result).toBeTrue();
  },
);
test("offline recovery replaces verifier once and revokes existing sessions", async () => {
  const { auth, login, token } = await setup();
  await auth.setup(token, "admin", secret);
  const session = await login();
  const code = await auth.issueRecovery(session, secret);
  const replacement = credential();
  await auth.recover("admin", code, replacement);
  await expect(auth.validate(session)).rejects.toThrow("denied");
  await expect(auth.recover("admin", code, secret)).rejects.toThrow("denied");
  await expect(login()).rejects.toThrow("denied");
  const raw = await auth.complete(
    "local",
    await auth.begin("local"),
    "admin",
    replacement,
  );
  expect((await auth.validate(raw)).role).toBe("Admin");
});
import { administration, registry } from "@bay-zero/core";
import { verificationMethods, type LinkChange } from "@bay-zero/contracts";
test("fresh proof is single-use, session/operation bound and protects the final login method", async () => {
  const { auth, login, token, tick } = await setup();
  await auth.setup(token, "admin", secret);
  const a = await login(),
    b = await login();
  const password = { authority: "password", subject: "admin" };
  const change: LinkChange = {
    operation: "unlink",
    current: password,
    target: password,
  };
  const begin = async () => (await auth.beginChange(a, change)).attempt;
  const attempt = await begin();
  await expect(auth.completeChange(b, change, attempt, secret)).rejects.toThrow(
    "denied",
  );
  await expect(auth.completeChange(a, change, attempt, secret)).rejects.toThrow(
    "denied",
  );
  await expect(
    auth.completeChange(
      a,
      { ...change, operation: "link" },
      await begin(),
      secret,
      secret,
    ),
  ).rejects.toThrow("denied");
  await expect(
    auth.completeChange(a, change, await begin(), secret),
  ).rejects.toThrow("denied");
  const expired = await begin();
  tick(120001);
  await expect(auth.completeChange(a, change, expired, secret)).rejects.toThrow(
    "denied",
  );
  expect(await auth.links(a)).toEqual([password]);
});
test("managed verification Provider authenticates both sides and linked login survives password removal", async () => {
  const { auth, login, token, r, db, provider } = await setup();
  const root = mkdtempSync(join(tmpdir(), "bay-proof-"));
  cleanup.push(() => rmSync(root, { recursive: true }));
  const admin = await administration(root, r, db);
  cleanup.push(admin.close);
  const id = crypto.randomUUID(),
    capabilities = Object.values(verificationMethods("demo"));
  const reg = await registry(db);
  await reg.save({
    id,
    scope: "instance",
    revision: "abc",
    active: true,
    grants: [],
    manifest: {
      schema: 1,
      id: "demo",
      kind: "provider",
      version: "1.0.0",
      permissions: [],
      capabilities,
      dependencies: {},
      start: ["bun", "run.ts"],
    },
  });
  const key = r.issue({
    name: id,
    kind: "provider",
    grants: new Set(),
    provides: new Set(capabilities),
  });
  const child = Bun.spawn(
    [process.execPath, import.meta.dir + "/verification-worker.ts"],
    { stdin: "pipe" },
  );
  cleanup.push(async () => {
    child.kill();
    await child.exited;
  });
  const proof = credential();
  child.stdin.write(JSON.stringify({ token: key, url: r.url, secret: proof }));
  child.stdin.end();
  while (!r.registered(id)) await Bun.sleep(5);
  const user = await auth.setup(token, "admin", secret);
  const a = await login(),
    password = { authority: "password", subject: "admin" },
    demo = { authority: "demo", subject: "verified-user" };
  await admin.handle("/admin/verification", { id, authority: "demo" }, user);
  const service = await identity(
    db,
    provider.client,
    verifier(token),
    {},
    Date.now,
    admin.methods,
  );
  const change: LinkChange = {
    operation: "link",
    current: password,
    target: demo,
  };
  const api = localApi(service);
  cleanup.push(api.close);
  async function post(path: string, body: unknown, session = a) {
    return fetch(api.url + path, {
      method: "POST",
      headers: { authorization: "Bearer " + session },
      body: JSON.stringify(body),
    });
  }
  const start = await service.beginChange(a, change);
  await expect(
    service.completeChange(a, change, start.attempt, secret, "wrong"),
  ).rejects.toThrow("denied");
  const fresh = await service.beginChange(a, change);
  await expect(
    service.completeChange(
      a,
      change,
      fresh.attempt,
      secret + "bad",
      proof + fresh.target,
    ),
  ).rejects.toThrow("denied");
  const next = (await (await post("/identities/begin", { change })).json()) as {
    attempt: string;
    target: string;
  };
  expect(
    (
      await post("/identities/complete", {
        change,
        attempt: next.attempt,
        proof: secret,
        newProof: proof + next.target,
      })
    ).status,
  ).toBe(200);
  expect(await service.links(a)).toEqual([password, demo]);
  const second = await auth.create(a, "second", secret);
  const b = await login(second.name);
  const duplicate = {
    ...change,
    current: { authority: "password", subject: second.name },
  };
  const dup = await service.beginChange(b, duplicate);
  await expect(
    service.completeChange(
      b,
      duplicate,
      dup.attempt,
      secret,
      proof + dup.target,
    ),
  ).rejects.toThrow("denied");
  const unlink: LinkChange = {
    operation: "unlink",
    current: demo,
    target: password,
  };
  const remove = await service.beginChange(a, unlink);
  await service.completeChange(
    a,
    unlink,
    remove.attempt,
    proof + remove.current,
  );
  await expect(login()).rejects.toThrow("denied");
  const attempt = await service.beginVerified("browser", "demo");
  const raw = await service.completeVerified(
    "browser",
    attempt.attempt,
    proof + attempt.current,
  );
  expect((await service.validate(raw)).id).toBe(user.id);
  const last = { ...unlink, target: demo };
  const final = await service.beginChange(raw, last);
  await expect(
    service.completeChange(raw, last, final.attempt, proof + final.current),
  ).rejects.toThrow("denied");
});
test("host emergency credentials expire, create a separate admin and cannot replay", async () => {
  const { auth, token, tick } = await setup();
  await expect(auth.issueEmergency()).rejects.toThrow("denied");
  const original = await auth.setup(token, "admin", secret);
  const old = await auth.issueEmergency();
  tick(600001);
  await expect(auth.emergency(old, "rescue", secret)).rejects.toThrow("denied");
  const current = await auth.issueEmergency();
  const rescue = await auth.emergency(current, "rescue", secret);
  expect(rescue.role).toBe("Admin");
  expect(rescue.id).not.toBe(original.id);
  await expect(auth.emergency(current, "again", secret)).rejects.toThrow(
    "denied",
  );
});
test("an authority stays pinned after uninstall and restart", async () => {
  const { r, db } = await setup();
  const root = mkdtempSync(join(tmpdir(), "bay-pins-"));
  cleanup.push(() => rmSync(root, { recursive: true }));
  const reg = await registry(db);
  const actor = { role: "Admin", id: "admin" };
  const caps = Object.values(verificationMethods("demo"));
  const first = crypto.randomUUID(),
    second = crypto.randomUUID();
  for (const id of [first, second])
    await reg.save({
      id,
      scope: "instance",
      revision: "abc",
      active: false,
      grants: [],
      manifest: {
        schema: 1,
        id: "demo",
        kind: "provider",
        version: "1.0.0",
        permissions: [],
        capabilities: caps,
        dependencies: {},
        start: ["bun", "run.ts"],
      },
    });
  const admin = await administration(root, r, db);
  try {
    await admin.handle(
      "/admin/verification",
      { id: first, authority: "demo" },
      actor,
    );
    await expect(
      admin.handle(
        "/admin/verification",
        { id: second, authority: "demo" },
        actor,
      ),
    ).rejects.toThrow("migration required");
    await reg.remove(first);
  } finally {
    await admin.close();
  }
  const restarted = await administration(root, r, db);
  cleanup.push(restarted.close);
  await expect(
    restarted.handle(
      "/admin/verification",
      { id: second, authority: "demo" },
      actor,
    ),
  ).rejects.toThrow("migration required");
  expect(restarted.methods.has("demo")).toBeFalse();
});
import { authentication } from "@bay-zero/sdk";
test("SDK binds changes to its own session and exact target", async () => {
  const { auth, token } = await setup();
  await auth.setup(token, "admin", secret);
  const api = localApi(auth);
  cleanup.push(api.close);
  const sdk = authentication(api.url);
  const id = credential(),
    { attempt } = await sdk.begin(id);
  await sdk.complete(id, attempt, "admin", secret);
  expect((await sdk.validate()).name).toBe("admin");
  const [current] = await sdk.links();
  const change: LinkChange = {
    operation: "unlink",
    current: current!,
    target: current!,
  };
  const start = await sdk.beginChange(change);
  await expect(
    sdk.completeChange(
      { ...change, target: { authority: "password", subject: "other" } },
      start.attempt,
      secret,
    ),
  ).rejects.toThrow("403");
  await sdk.revoke();
  await expect(sdk.links()).rejects.toThrow("403");
});
import { objectProvider, fileStorage } from "@bay-zero/core";
test("Admin file store route takes precedence over generic administration", async () => {
  const { auth, login, token, db, r } = await setup();
  await auth.setup(token, "admin", secret);
  const dir = mkdtempSync(join(tmpdir(), "bay-store-"));
  cleanup.push(() => rmSync(dir, { recursive: true }));
  const admin = await administration(dir, r, db);
  cleanup.push(admin.close);
  const objects = await objectProvider(r, await admin.objects.read());
  cleanup.push(objects.close);
  const files = await fileStorage(r, db, objects);
  cleanup.push(files.close);
  const api = localApi(auth, undefined, admin, undefined, files);
  cleanup.push(api.close);
  const session = await login();
  const res = await fetch(api.url + "/admin/file-store", {
    method: "POST",
    headers: { authorization: "Bearer " + session },
    body: JSON.stringify({ kind: "local" }),
  });
  expect(await res.json()).toEqual({ restartRequired: true });
});
