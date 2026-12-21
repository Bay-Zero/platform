import { test, expect } from "bun:test";
import { connect } from "@bay-zero/sdk";
import { router } from "@bay-zero/core";
import { codes } from "@bay-zero/contracts";
test("nested authority is socket bound, grant constrained and expires with parent", async () => {
  const r = router(),
    action = "app.v1.act",
    inspect = "core.v1.inspect";
  r.embed(inspect, async (_, ctx) => [ctx.user, ctx.origin]);
  const late = Promise.withResolvers<unknown>(),
    handle = Promise.withResolvers<string>(),
    resume = Promise.withResolvers<void>();
  const grants = new Set([action, inspect]);
  const app = connect(
    r.url,
    r.issue({
      name: "app",
      kind: "app",
      grants,
      provides: new Set(),
      user: "alice",
    }),
  );
  const key = r.issue({
    name: "service",
    kind: "service",
    grants: new Set([inspect]),
    provides: new Set([action]),
  });
  const service = connect(r.url, key, {
    [action]: async (_, ctx): Promise<unknown> => {
      handle.resolve(ctx.correlation);
      await resume.promise;
      if (grants.has(inspect))
        setTimeout(() => {
          service.call(inspect, {}).then(late.resolve, late.reject);
        }, 50);
      return service.call(inspect, { user: "bob" });
    },
  });
  const other = new WebSocket(r.url, {
    headers: { Authorization: "Bearer " + key },
  });
  try {
    while (!service.ready || !app.ready || other.readyState !== 1)
      await Bun.sleep(5);
    const result = app.call(action, { user: "bob" });
    const parent = await handle.promise;
    const forged = new Promise<number>(
      (resolve) =>
        (other.onmessage = (e) => resolve(JSON.parse(e.data).error.code)),
    );
    other.send(
      JSON.stringify({
        jsonrpc: "2.0",
        method: inspect,
        id: 1,
        params: { parent, input: {} },
      }),
    );
    expect(await forged).toBe(codes.denied);
    resume.resolve();
    expect(await result).toEqual(["alice", "app"]);
    await expect(late.promise).rejects.toMatchObject({ code: codes.denied });
    grants.delete(inspect);
    await expect(app.call(action, {})).rejects.toThrow();
  } finally {
    other.close();
    app.close();
    service.close();
    await r.stop();
  }
});
import { events } from "@bay-zero/contracts";
test("Events enforce recipient scope, restore subscriptions, and honor revoked grants", async () => {
  const r = router(),
    topic = {
      name: "news.v1.changed",
      validate: (v: unknown): v is number => typeof v === "number",
    };
  const grants = new Set([
    events.subscribe,
    events.unsubscribe,
    "subscribe." + topic.name,
  ]);
  const sub = (user: string) =>
    connect(r.url, r.issue({ name: user, user, grants, provides: new Set() }));
  const a = sub("alice"),
    b = sub("bob");
  const pub = connect(
    r.url,
    r.issue({
      name: "news",
      user: "alice",
      grants: new Set([events.publish, "publish." + topic.name]),
      provides: new Set(),
    }),
  );
  const seen: number[] = [];
  try {
    while (!a.ready || !b.ready || !pub.ready) await Bun.sleep(5);
    const off = await a.subscribe(topic, (n) => seen.push(n));
    await b.subscribe(topic, (n) => seen.push(-n));
    await pub.publish(topic, 1);
    while (!seen.length) await Bun.sleep(5);
    r.disconnect("alice");
    while (a.ready) await Bun.sleep(5);
    await pub.publish(topic, 2);
    while (!a.ready) await Bun.sleep(5);
    await pub.publish(topic, 3);
    while (seen.length < 2) await Bun.sleep(5);
    grants.delete("subscribe." + topic.name);
    await pub.publish(topic, 4);
    await off();
    expect(seen).toEqual([1, 3]);
  } finally {
    a.close();
    b.close();
    pub.close();
    await r.stop();
  }
});
test("a stalled subscriber reaches its queue limit without blocking another peer", async () => {
  const r = router({ queueBytes: 131072, messageBytes: 65536 });
  const topic = {
    name: "load.v1.sample",
    validate: (v: unknown): v is string => typeof v === "string",
  };
  const sub = (name: string) =>
    r.issue({
      name,
      grants: new Set([events.subscribe, "subscribe." + topic.name]),
      provides: new Set(),
    });
  const healthy = connect(r.url, sub("healthy"));
  const publisher = connect(
    r.url,
    r.issue({
      name: "load",
      grants: new Set([events.publish, "publish." + topic.name]),
      provides: new Set(),
    }),
  );
  const stalled = Bun.spawn(
    [process.execPath, import.meta.dir + "/stalled-subscriber.ts"],
    { stdin: "pipe", stdout: "pipe" },
  );
  try {
    stalled.stdin.write(
      JSON.stringify({ url: r.url, token: sub("stalled"), topic: topic.name }),
    );
    stalled.stdin.end();
    const ready = await stalled.stdout.getReader().read();
    expect(new TextDecoder().decode(ready.value)).toContain("ready");
    while (!healthy.ready || !publisher.ready) await Bun.sleep(5);
    let last = "";
    await healthy.subscribe(topic, (v) => (last = v));
    const payload = "x".repeat(48000);
    for (let i = 0; i < 512 && r.registered("stalled"); i++)
      await publisher.publish(topic, payload);
    expect(r.registered("stalled")).toBeFalse();
    await publisher.publish(topic, "final");
    while (last !== "final") await Bun.sleep(5);
    expect(healthy.ready).toBeTrue();
  } finally {
    stalled.kill();
    await stalled.exited;
    healthy.close();
    publisher.close();
    await r.stop();
  }
});
