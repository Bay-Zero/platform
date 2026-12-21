import { linuxSample } from "./capacity";
import { record, type Telemetry, type Observation } from "@bay-zero/contracts";
import { table } from "@bay-zero/sdk";
import type { router } from "./index";
import type { storage } from "./storage";
const defaults = {
  queue: 1024,
  batch: 64,
  flushMs: 5000,
  retentionMs: 7 * 86400000,
  maxBytes: 100 * 1024 ** 2,
  sample: 0.01,
  subscribers: 8,
  streamDepth: 32,
  rate: 100,
  windowMs: 1000,
};
const name = "core.telemetry",
  store = table<{ id: string; data: string; bytes: number; created: number }>(
    name,
  );
function valid(v: unknown): v is Telemetry {
  if (
    !record(v) ||
    typeof v.name !== "string" ||
    !/^([a-z][a-z0-9_]*\.)*[a-z][a-z0-9_]*$/.test(v.name) ||
    v.name.length > 96 ||
    /password|secret|token|credential|authorization/i.test(v.name)
  )
    return false;
  switch (v.kind) {
    case "health":
      return Object.keys(v).length === 3 && typeof v.healthy === "boolean";
    case "log":
      return (
        Object.keys(v).length === 3 &&
        ["info", "warn", "error"].includes(String(v.level)) &&
        typeof v.level === "string"
      );
    case "trace":
      return (
        Object.keys(v).length === 4 &&
        typeof v.error === "boolean" &&
        typeof v.durationMs === "number" &&
        v.durationMs >= 0 &&
        Number.isFinite(v.durationMs)
      );
    case "counter":
    case "gauge":
    case "histogram":
      return Object.keys(v).length === 3 && Number.isFinite(v.value);
    default:
      return false;
  }
}
export async function telemetry(
  r: ReturnType<typeof router>,
  db: ReturnType<typeof storage>,
  options: Partial<typeof defaults> = {},
  now = Date.now,
) {
  const l = { ...defaults, ...options };
  if (
    !Object.entries(l).every(([k, v]) =>
      k === "sample" ? v >= 0 && v <= 1 : Number.isSafeInteger(v) && v > 0,
    )
  )
    throw Error("bad telemetry limits");
  const p = {
    connection: crypto.randomUUID(),
    actor: "operations",
    delegation: "",
    shared: new Set<string>(),
    grants: new Set(["insert", "delete", "select"].map((k) => name + ":" + k)),
  };
  await db.migrate({
    name,
    version: 1,
    scope: "instance",
    columns: {
      id: { type: "text" },
      data: { type: "json" },
      bytes: { type: "integer" },
      created: { type: "integer" },
    },
  });
  const queue: Observation[] = [],
    streams = new Set<ReadableStreamDefaultController<string>>();
  let dropped = 0,
    bytes = 0,
    flushing: Promise<void> | undefined;
  const rates = new Map<string, { until: number; count: number }>();
  function submit(event: Observation) {
    if (
      event.kind === "trace" &&
      !event.error &&
      parseInt(event.traceparent.slice(3, 11), 16) / 2 ** 32 >= l.sample
    )
      return;
    if (queue.length >= l.queue) {
      dropped++;
      return;
    }
    queue.push(event);
    for (const stream of streams) {
      if (!stream.desiredSize) {
        dropped++;
        continue;
      }
      stream.enqueue(JSON.stringify(event) + "\n");
    }
  }
  r.observe(submit);
  const off = r.embed(
    "bay.operations.v1.submit",
    async (v, ctx) => {
      if (!valid(v) || !v.name.startsWith(ctx.namespace + "."))
        throw Error("invalid telemetry");
      let rate = rates.get(ctx.connection);
      if (!rate || rate.until <= now()) {
        rate = { until: now() + l.windowMs, count: 0 };
        rates.set(ctx.connection, rate);
      }
      if (++rate.count > l.rate) {
        dropped++;
        throw Error("overloaded");
      }
      submit({
        ...v,
        reported: true,
        source: ctx.caller,
        timestamp: now(),
        traceparent: ctx.traceparent,
        ...(ctx.parentSpan && { parent: ctx.parentSpan }),
      });
      return null;
    },
    valid,
  );
  const disconnect = r.onDisconnect((id) => rates.delete(id));
  async function account() {
    let after = "",
      total = 0;
    for (;;) {
      const rows = await db.query(p, {
        ...store.select({ column: "id", op: ">", value: after }),
        columns: ["id", "bytes"],
      });
      if (!rows.length) break;
      for (const row of rows) {
        total += Number(row.bytes);
        after = String(row.id);
      }
    }
    bytes = total;
  }
  async function evict() {
    for (;;) {
      const rows = await db.query(p, {
        ...store.select(),
        columns: ["id", "bytes", "created"],
      });
      if (!rows.length) return;
      for (const row of rows) {
        if (bytes <= l.maxBytes && Number(row.created) > now() - l.retentionMs)
          return;
        await db.query(p, store.delete(store.eq("id", String(row.id))));
        bytes -= Number(row.bytes);
      }
    }
  }
  await account();
  await evict();
  async function save() {
    const batch = queue.splice(0, l.batch);
    if (batch.length) {
      const created = now(),
        data = JSON.stringify(batch),
        size = Buffer.byteLength(data);
      if (size > l.maxBytes) {
        dropped += batch.length;
        return;
      }
      try {
        await db.query(
          p,
          store.insert({
            id: String(created).padStart(16, "0") + crypto.randomUUID(),
            data,
            created,
            bytes: size,
          }),
        );
        bytes += size;
      } catch {
        dropped += batch.length;
        await account();
        throw Error("telemetry unavailable");
      }
    }
    await evict();
  }
  function flush() {
    return (flushing ??= save().finally(() => {
      flushing = undefined;
    }));
  }
  async function sampleHost(ids: string[]) {
    for (const id of ids) {
      if (queue.length >= l.queue) {
        dropped++;
        break;
      }
      const usage = await linuxSample(id).catch(() => undefined);
      if (!usage) continue;
      const traceparent =
        "00-" +
        crypto.randomUUID().replaceAll("-", "") +
        "-" +
        crypto.randomUUID().replaceAll("-", "").slice(0, 16) +
        "-00";
      for (const [name, value] of [
        ["host.memory_bytes", usage.memory],
        ["host.cpu_ms", usage.usage],
      ] as const)
        if (Number.isFinite(value))
          submit({
            kind: "gauge",
            name,
            value,
            source: id,
            timestamp: now(),
            reported: false,
            traceparent,
          });
    }
  }
  const timer = setInterval(
    () => void flush().catch(() => console.warn("Telemetry unavailable")),
    l.flushMs,
  );
  return {
    flush,
    sampleHost,
    stats: () => ({
      dropped,
      bytes,
      queued: queue.length,
      subscribers: streams.size,
    }),
    async query(filter: { after?: string; source?: string; kind?: string }) {
      const row = (
        await db.query(p, {
          ...store.select({ column: "id", op: ">", value: filter.after ?? "" }),
          limit: 1,
        })
      )[0];
      if (!row) return { events: [] };
      const events: Observation[] = JSON.parse(String(row.data));
      return {
        events: events.filter(
          (e) =>
            (!filter.source || filter.source === e.source) &&
            (!filter.kind || filter.kind === e.kind),
        ),
        after: row.id,
      };
    },
    stream(signal: AbortSignal) {
      if (streams.size >= l.subscribers || signal.aborted)
        throw Error("unavailable");
      let controller: ReadableStreamDefaultController<string>;
      function close() {
        if (streams.delete(controller)) controller.close();
        signal.removeEventListener("abort", close);
      }
      return new ReadableStream<string>(
        {
          start(c) {
            controller = c;
            streams.add(c);
            signal.addEventListener("abort", close, { once: true });
          },
          cancel() {
            streams.delete(controller);
            signal.removeEventListener("abort", close);
          },
        },
        { highWaterMark: l.streamDepth },
      ).pipeThrough(new TextEncoderStream());
    },
    async close() {
      clearInterval(timer);
      r.observe(undefined);
      off();
      disconnect();
      for (const c of streams) c.close();
      streams.clear();
      await flushing;
      while (queue.length) await flush();
    },
  };
}
