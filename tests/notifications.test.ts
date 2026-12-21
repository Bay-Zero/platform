import { test, expect } from "bun:test";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, rmSync } from "node:fs";
import { router, bootstrap, hostKeys } from "@bay-zero/core";
import { notifications } from "../packages/core/notifications";
import { jobService } from "../packages/core/jobs";
import { connect } from "@bay-zero/sdk";
import { deliveryMethod, type NotificationsApi } from "@bay-zero/contracts";
import type { Installation } from "../packages/core/registry";
test("notification delivery survives outage, respects grants, endpoint replacement and device validity", async () => {
  const root = mkdtempSync(join(tmpdir(), "bay-notify-")),
    r = router();
  const db = await bootstrap(r, join(root, "db"));
  const create = "bay.notifications.v1.create",
    list = "bay.notifications.v1.list",
    read = "bay.notifications.v1.read",
    cross = "bay.notifications.v1.crossUser";
  const grants = [create, list, read],
    method = deliveryMethod("push");
  const target: Installation = {
    id: "target",
    scope: "instance",
    revision: "abc",
    active: true,
    grants: [],
    manifest: {
      schema: 1,
      id: "push",
      kind: "provider",
      version: "1.0.0",
      permissions: [],
      capabilities: [method],
      dependencies: {},
      start: ["bun"],
    },
  };
  const source: Installation = {
    ...target,
    id: "origin",
    grants,
    manifest: { ...target.manifest, kind: "app", capabilities: [] },
  };
  const resolve = async () => target.id,
    items = async () => [target, source];
  r.configureProviders(resolve, [method]);
  let device = true;
  const auth = {
    active: async (user: string) => ["one", "two"].includes(user),
    validDevice: async () => device,
    currentDevice: async () => ({ user: "one", id: "phone" }),
  };
  const notices = await notifications(
    r,
    db.db,
    auth,
    hostKeys(root),
    resolve,
    items,
  );
  const jobs = await jobService(
    r,
    db.db,
    { active: auth.active, list: items, jobGrants: async () => undefined },
    { pollMs: 500 },
    notices.work,
  );
  const off = notices.bind(jobs.queue);
  const permissions = new Set(grants);
  const user = (name: string, user: string) =>
    connect<NotificationsApi>(
      r.url,
      r.issue({
        name,
        user,
        kind: "app",
        grants: permissions,
        provides: new Set(),
      }),
    );
  const a = user("origin", "one"),
    b = user("origin", "two"),
    external = user("external.demo", "one");
  let result = "delivered";
  const seen: unknown[] = [];
  const token = r.issue({
    name: "target",
    kind: "provider",
    grants: new Set(),
    provides: new Set([method]),
  });
  let provider: ReturnType<typeof connect> | undefined;
  try {
    while (!a.ready || !b.ready || !external.ready) await Bun.sleep(5);
    await notices.register("session", "push", "first");
    const message = "hello";
    await expect(
      a.call(create, { message, recipient: "two" }),
    ).rejects.toThrow();
    permissions.add(cross);
    source.grants.push(cross);
    await expect(
      external.call(create, { message, recipient: "two" }),
    ).rejects.toThrow();
    await expect(
      a.call(create, { message, recipient: "disabled" }),
    ).rejects.toThrow();
    await a.call(create, { message, recipient: "two" });
    expect(await b.call(list, {})).toHaveLength(1);
    await expect(a.call(create, { message, retry: true })).rejects.toThrow();
    const { id } = await a.call(create, { message });
    await jobs.queue.tick();
    await b.call(read, { id });
    expect((await a.call(list, {}))[0]).toMatchObject({
      read: false,
      delivery: ["paused"],
    });
    await a.call(read, { id });
    await notices.register("session", "push", "replacement");
    provider = connect(r.url, token, {
      [method]: async (input) => {
        seen.push(input);
        return result;
      },
    });
    while (!provider.ready) await Bun.sleep(5);
    await Bun.sleep(560);
    await jobs.queue.tick();
    await jobs.queue.drain();
    expect(seen).toEqual([
      { message, token: "replacement", key: expect.any(String) },
    ]);
    expect((await a.call(list, {}))[0]).toMatchObject({
      read: true,
      delivery: ["complete"],
    });
    result = "invalid";
    await a.call(create, { message: "invalid" });
    await jobs.queue.tick();
    await jobs.queue.drain();
    await a.call(create, { message: "ignored" });
    await jobs.queue.tick();
    await jobs.queue.drain();
    expect(seen).toHaveLength(2);
    await notices.register("session", "push", "again");
    device = false;
    await a.call(create, { message: "revoked" });
    await jobs.queue.tick();
    await jobs.queue.drain();
    expect(seen).toHaveLength(2);
  } finally {
    a.close();
    b.close();
    external.close();
    provider?.close();
    off();
    await jobs.close();
    await db.close();
    await r.stop();
    rmSync(root, { recursive: true, force: true });
  }
});
