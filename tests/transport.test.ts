import { afterEach, test, expect } from "bun:test";
import { connect } from "@bay-zero/sdk";
import { router } from "@bay-zero/core";
import { codes, type Limits } from "@bay-zero/contracts";
const method = "test.v1.echo";
const cleanup: Array<() => unknown> = [];
afterEach(async () => {
  for (const fn of cleanup.reverse()) await fn();
  cleanup.length = 0;
});
export async function until(fn: () => boolean) {
  const start = performance.now();
  while (!fn()) {
    if (performance.now() - start > 2000) throw Error("wait timed out");
    await Bun.sleep(5);
  }
}
function setup(l: Partial<Limits> = {}) {
  const r = router(l);
  cleanup.push(() => r.stop());
  const grants = new Set([method]);
  const token = r.issue({ name: "caller", grants, provides: new Set() });
  const provider = r.issue({
    name: "provider",
    grants: new Set(),
    provides: new Set([method]),
  });
  const c = connect(r.url, token);
  cleanup.push(() => c.close());
  function raw(key: string) {
    const socket = new WebSocket(r.url, {
      headers: { Authorization: "Bearer " + key },
    });
    cleanup.push(() => socket.close());
    const inbox: any[] = [];
    socket.onmessage = (e) => inbox.push(JSON.parse(e.data));
    return {
      socket,
      inbox,
      send: (m: object) =>
        socket.send(JSON.stringify({ jsonrpc: "2.0", ...m })),
    };
  }
  return { r, grants, c, token, provider, raw };
}
test("child process, denied grants and authenticated caller", async () => {
  const { r, c, provider, grants } = setup();
  const child = Bun.spawn([process.execPath, import.meta.dir + "/worker.ts"], {
    stdin: "pipe",
  });
  cleanup.push(async () => {
    child.kill();
    await child.exited;
  });
  child.stdin.write(JSON.stringify({ url: r.url, token: provider }));
  child.stdin.end();
  await until(() => r.connections === 2 && c.ready);
  await until(() => r.has(method));
  expect(await c.call(method, { caller: "fake" })).toEqual({
    input: { caller: "fake" },
    caller: "caller",
  });
  grants.clear();
  await expect(c.call(method, {})).rejects.toMatchObject({
    code: codes.denied,
  });
});
test("timeout cancels handler, bounded pending and queue", async () => {
  const { c, r } = setup({ pending: 1, queueBytes: 512 });
  let aborted = false;
  r.embed(
    method,
    async (_, ctx) =>
      new Promise((resolve) =>
        ctx.signal.addEventListener("abort", () => {
          aborted = true;
          resolve(null);
        }),
      ),
  );
  await until(() => c.ready);
  const slow = expect(
    c.call(method, {}, { timeoutMs: 100 }),
  ).rejects.toMatchObject({ code: codes.timeout });
  await expect(c.call(method, {})).rejects.toMatchObject({ code: codes.busy });
  await slow;
  await until(() => aborted);
  await expect(
    c.call(method, { large: "x".repeat(1024) }),
  ).rejects.toMatchObject({ code: codes.unavailable });
});
test("forged response ignored and duplicate ID disconnects", async () => {
  const { r, raw, provider, token } = setup();
  const a = raw(provider),
    b = raw(token),
    fake = raw(token);
  await until(
    () =>
      r.connections === 4 &&
      a.socket.readyState === 1 &&
      b.socket.readyState === 1 &&
      fake.socket.readyState === 1,
  );
  a.send({
    method: "bay.rpc.v1.register",
    id: 1,
    params: { methods: [method] },
  });
  await until(() => a.inbox.length === 1);
  b.send({ method, id: 5 });
  await until(() => a.inbox.length === 2);
  fake.send({ id: a.inbox[1].id, result: "fake" });
  await Bun.sleep(10);
  a.send({ id: a.inbox[1].id, result: "real" });
  await until(() => b.inbox.length === 1);
  expect(b.inbox[0].result).toBe("real");
  b.send({ method, id: 6 });
  b.send({ method, id: 6 });
  await until(() => b.socket.readyState === 3);
});
test("disconnect drops pending, reconnect registers without replay", async () => {
  const { r, c, provider } = setup();
  let calls = 0;
  const p = connect(r.url, provider, {
    [method]: async (_, ctx) => {
      if (++calls === 1)
        await new Promise<void>((resolve) =>
          ctx.signal.addEventListener("abort", () => resolve()),
        );
      return calls;
    },
  });
  cleanup.push(() => p.close());
  await until(() => c.ready && p.ready);
  const pending = expect(c.call(method, {})).rejects.toMatchObject({
    code: codes.unavailable,
  });
  await until(() => calls === 1);
  r.disconnect("provider");
  await pending;
  await until(() => r.has(method) && p.ready);
  expect(await c.call(method, {})).toBe(2);
  r.revoke(provider);
  await until(() => !p.ready);
  expect(r.has(method)).toBeFalse();
});
test("oversized frame closes connection", async () => {
  const { raw, token } = setup({ messageBytes: 256 });
  const peer = raw(token);
  await until(() => peer.socket.readyState === 1);
  peer.send({ method, id: 1, params: { x: "x".repeat(512) } });
  await until(() => peer.socket.readyState === 3);
});
test("silent TCP peer fails heartbeat", async () => {
  const { r, token, c } = setup({ heartbeatMs: 50 });
  const socket = await Bun.connect({
    hostname: "127.0.0.1",
    port: Number(new URL(r.url).port),
    socket: {
      open(s) {
        s.write(
          [
            "GET / HTTP/1.1",
            "Host: localhost",
            "Connection: Upgrade",
            "Upgrade: websocket",
            "Sec-WebSocket-Version: 13",
            "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
            "Authorization: Bearer " + token,
            "",
            "",
          ].join("\r\n"),
        );
      },
      data() {},
    },
  });
  cleanup.push(() => socket.end());
  await until(() => r.connections === 2 && c.ready);
  await until(() => r.connections === 1);
  expect(c.ready).toBeTrue();
});

test("startup permits outbound calls but defers authenticated route readiness", async () => {
  const r = router();
  cleanup.push(() => r.stop());
  const init = "test.v1.initialize";
  r.embed(init, async () => true);
  for (const success of [false, true]) {
    const name = crypto.randomUUID();
    const token = r.issue({
      name,
      grants: new Set([init]),
      provides: new Set([method]),
    });
    const startup = Promise.withResolvers<boolean>();
    const client = connect(
      r.url,
      token,
      { [method]: async () => true },
      { startup: startup.promise },
    );
    cleanup.push(() => client.close());
    await until(() => client.initializing);
    expect(await client.call(init, {})).toBe(true);
    expect(client.ready).toBe(false);
    expect(r.registered(name)).toBe(false);
    expect(r.ready(name, method)).toBe(false);
    startup.resolve(success);
    await until(() => (success ? client.ready : !client.initializing));
    expect(r.registered(name)).toBe(success);
    expect(r.ready(name, method)).toBe(success);
    client.close();
  }
});
