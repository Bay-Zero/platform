import {
  deliveryMethod,
  record,
  type NotificationRequest,
} from "@bay-zero/contracts";
import { connect, table } from "@bay-zero/sdk";
import { secrets, type Keyring } from "./configuration";
import type { router, Invocation } from "./index";
import type { storage } from "./storage";
import type { identity } from "./identity";
import type { Selector } from "./providers";
import type { Installation } from "./registry";
import type { Work, Job, scheduler } from "./scheduler";
const service = "core.notifications",
  create = "bay.notifications.v1.create",
  cross = "bay.notifications.v1.crossUser";
const inbox = "core.notifications",
  devices = "core.endpoints";
type Message = {
  id: string;
  recipient: string;
  message: string;
  created: number;
  read: boolean;
  deliveries: string;
};
type Endpoint = {
  id: string;
  owner: string;
  device: string;
  method: string;
  provider: string;
  token: string;
  revision: string;
  valid: boolean;
};
const messages = table<Message>(inbox),
  endpoints = table<Endpoint>(devices);
type Auth = Pick<
  Awaited<ReturnType<typeof identity>>,
  "validDevice" | "currentDevice" | "active"
>;
const defaults = {
  maxMessageBytes: 4096,
  maxTokenBytes: 4096,
  maxEndpoints: 16,
  pageSize: 20,
};
export async function notifications(
  r: ReturnType<typeof router>,
  db: ReturnType<typeof storage>,
  auth: Auth,
  ring: Keyring,
  resolve: Selector,
  list: () => Promise<Installation[]>,
  options: Partial<typeof defaults> = {},
) {
  const limits = { ...defaults, ...options };
  if (!Object.values(limits).every((n) => Number.isSafeInteger(n) && n > 0))
    throw Error("bad limits");
  const vault = secrets(ring);
  const p = {
    connection: crypto.randomUUID(),
    actor: "notifications",
    delegation: "",
    shared: new Set<string>(),
    grants: new Set([
      "core.jobs:insert",
      ...[devices, inbox].flatMap((n) =>
        ["select", "insert", "update"].map((k) => n + ":" + k),
      ),
    ]),
  };
  const text = { type: "text" } as const;
  await db.migrate({
    name: inbox,
    scope: "instance",
    version: 1,
    columns: {
      id: text,
      recipient: text,
      message: text,
      created: { type: "integer" },
      read: { type: "boolean" },
      deliveries: { type: "json" },
    },
    indexes: [{ columns: ["recipient"] }],
  });
  await db.migrate({
    name: devices,
    scope: "instance",
    version: 1,
    columns: {
      id: text,
      owner: text,
      device: text,
      method: text,
      provider: text,
      token: { type: "json" },
      revision: text,
      valid: { type: "boolean" },
    },
    indexes: [{ columns: ["owner"] }],
  });
  async function endpoint(id: string, h?: string) {
    const [row] = await db.query(
      p,
      endpoints.select(endpoints.eq("id", id)),
      h,
    );
    return row as Endpoint | undefined;
  }
  async function transaction<T>(fn: (h: string) => Promise<T>) {
    const h = await db.begin(p);
    let result: T;
    try {
      result = await fn(h);
    } catch (e) {
      await db.finish(p, h, false).catch(() => {});
      throw e;
    }
    await db.finish(p, h, true);
    return result;
  }
  async function disableDevice(device: string) {
    await db.query(
      p,
      endpoints.update(endpoints.eq("device", device), {
        valid: false,
        token: "null",
      }),
    );
  }
  async function register(raw: string, channel: string, token: string) {
    const { id: device, user: owner } = await auth.currentDevice(raw);
    const method = deliveryMethod(channel),
      provider = await resolve(service, method, owner);
    if (!provider || !token || Buffer.byteLength(token) > limits.maxTokenBytes)
      throw Error("invalid endpoint");
    const id = device + "." + channel;
    const next = {
      owner,
      device,
      method,
      provider,
      token: JSON.stringify(vault.encrypt(id, token)),
      revision: crypto.randomUUID(),
      valid: true,
    };
    await transaction(async (h) => {
      const prior = await endpoint(id, h);
      if (!prior?.valid) {
        const enabled = await db.query(
          p,
          {
            ...endpoints.select({
              op: "and",
              terms: [
                endpoints.eq("owner", owner),
                endpoints.eq("valid", true),
              ],
            }),
            limit: limits.maxEndpoints,
            columns: ["id"],
          },
          h,
        );
        if (enabled.length >= limits.maxEndpoints)
          throw Error("endpoint capacity");
      }
      if (prior)
        await db.query(p, endpoints.update(endpoints.eq("id", id), next), h);
      else await db.query(p, endpoints.insert({ id, ...next }), h);
    });
  }
  async function checkEndpoint(j: Job) {
    const e = await endpoint(String(j.args.endpoint));
    if (
      !e?.valid ||
      e.provider !== j.target ||
      e.method !== j.method ||
      e.owner !== j.user ||
      !(await auth.active(e.owner))
    )
      return;
    if (!(await auth.validDevice(e.owner, e.device))) {
      await disableDevice(e.device);
      return;
    }
    const item = (await list()).find((i) => i.id === j.target);
    if (!item || (j.retry && !item.manifest.idempotent?.includes(j.method)))
      return;
    if (
      !item.active ||
      !r.ready(j.target, j.method) ||
      (await resolve(service, j.method, j.user)) !== j.target
    )
      return "pause";
    return e;
  }
  const work: Work = {
    async check(j) {
      const e = await checkEndpoint(j);
      return !e ? "revoke" : e === "pause" ? "pause" : "ready";
    },
    async run(j, signal) {
      const e = await checkEndpoint(j);
      if (!e || e === "pause") throw Error("unavailable");
      const [message] = await db.query(
        p,
        messages.select(messages.eq("id", String(j.args.message))),
      );
      if (!message || message.recipient !== e.owner) throw Error("denied");
      const key = r.issue({
        name: service,
        ...(j.trace && { trace: j.trace }),
        user: e.owner,
        expectedProvider: j.target,
        kind: "service",
        provides: new Set(),
        grants: new Set([j.method]),
      });
      const client = connect(r.url, key);
      try {
        while (!client.ready) {
          signal.throwIfAborted();
          await Bun.sleep(5);
        }
        const result = await client.call(
          j.method,
          {
            token: vault.decrypt(e.id, JSON.parse(e.token)),
            message: message.message,
            key: j.key,
          },
          { signal, timeoutMs: j.timeoutMs },
        );
        if (result === "delivered") return;
        if (result === "invalid")
          await db.query(
            p,
            endpoints.update(
              {
                op: "and",
                terms: [
                  endpoints.eq("id", e.id),
                  endpoints.eq("revision", e.revision),
                ],
              },
              { valid: false },
            ),
          );
        if (result === "invalid" || result === "failed") return "failed";
        throw Error("unconfirmed");
      } finally {
        client.close();
        r.revoke(key);
      }
    },
  };
  function bind(queue: Awaited<ReturnType<typeof scheduler>>) {
    async function publish(ctx: Invocation, input: NotificationRequest) {
      const recipient = input.recipient ?? ctx.user;
      if (!recipient || !(await auth.active(recipient)))
        throw Error("invalid recipient");
      const items = await list();
      if (recipient !== ctx.user) {
        if (
          ctx.origin.startsWith("external.") ||
          !ctx.grants.has(cross) ||
          !ctx.chain.every((id) =>
            items.some(
              (i) => i.id === id && i.active && i.grants.includes(cross),
            ),
          )
        )
          throw Error("denied");
      }
      const id = crypto.randomUUID();
      return transaction(async (h) => {
        const rows = await db.query(
          p,
          {
            ...endpoints.select({
              op: "and",
              terms: [
                endpoints.eq("owner", recipient),
                endpoints.eq("valid", true),
              ],
            }),
            limit: limits.maxEndpoints + 1,
          },
          h,
        );
        if (rows.length > limits.maxEndpoints)
          throw Error("too many endpoints");
        const ids: string[] = [];
        for (const row of rows) {
          const e = row as Endpoint;
          const target = items.find((i) => i.id === e.provider);
          if (input.retry && !target?.manifest.idempotent?.includes(e.method))
            throw Error("retry denied");
          const job = queue.prepare(
            {
              origin: ctx.origin,
              user: recipient,
              trace: { traceId: ctx.traceId, parent: ctx.span },
            },
            e.provider,
            {
              method: e.method,
              args: { message: id, endpoint: e.id },
              retry: input.retry ?? false,
            },
            "notifications",
          );
          await db.query(p, job.insert, h);
          ids.push(job.id);
        }
        await db.query(
          p,
          messages.insert({
            id,
            recipient,
            message: input.message,
            read: false,
            created: Date.now(),
            deliveries: JSON.stringify(ids),
          }),
          h,
        );
        return { id };
      });
    }
    function valid(v: unknown): v is NotificationRequest {
      return (
        record(v) &&
        typeof v.message === "string" &&
        !!v.message.trim() &&
        Buffer.byteLength(v.message) <= limits.maxMessageBytes &&
        (v.recipient === undefined || typeof v.recipient === "string") &&
        (v.retry === undefined || typeof v.retry === "boolean") &&
        Object.keys(v).every((k) =>
          ["recipient", "message", "retry"].includes(k),
        )
      );
    }
    const off = [
      r.embed(
        create,
        async (v, ctx) => {
          if (!valid(v)) throw Error("invalid notification");
          return publish(ctx, v);
        },
        valid,
      ),
      r.embed(
        "bay.notifications.v1.list",
        async (v, ctx) => {
          if (!ctx.user || !record(v)) throw Error("denied");
          const rows = await db.query(p, {
            ...messages.select(messages.eq("recipient", ctx.user)),
            offset: (v.offset ?? 0) as number,
            limit: limits.pageSize,
          });
          const result = [];
          for (const { deliveries, recipient, ...message } of rows) {
            const delivery = [];
            for (const id of JSON.parse(String(deliveries)))
              delivery.push((await queue.get(id)).state);
            result.push({ ...message, delivery });
          }
          return result;
        },
        (v) =>
          record(v) &&
          Object.keys(v).every(
            (k) => k === "offset" && Number.isSafeInteger(v.offset),
          ),
      ),
      r.embed(
        "bay.notifications.v1.read",
        async (v, ctx) => {
          if (!ctx.user || !record(v) || typeof v.id !== "string")
            throw Error("denied");
          await db.query(
            p,
            messages.update(
              {
                op: "and",
                terms: [
                  messages.eq("id", v.id),
                  messages.eq("recipient", ctx.user),
                ],
              },
              { read: true },
            ),
          );
          return null;
        },
        (v) =>
          record(v) && typeof v.id === "string" && Object.keys(v).length === 1,
      ),
    ];
    return () => {
      for (const f of off) f();
    };
  }
  return { work, bind, register, disableDevice };
}
