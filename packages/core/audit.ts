import {
  record,
  type AuditFilter,
  type AuditRecord,
  type Query,
} from "@bay-zero/contracts";
import { table } from "@bay-zero/sdk";
import type { Invocation, router } from "./index";
import type { storage } from "./storage";
type Entry = { id: string; data: string };
const name = "audit.records",
  settings = "audit.policies";
const rows = table<Entry>(name),
  policies = table<Entry>(settings);
const day = 86400000;
const defaults = {
  page: 32,
  rate: 60,
  windowMs: 60000,
  maxBytes: 4096,
  mandatoryMs: 365 * day,
  optionalMs: 30 * day,
  sweepMs: day,
};
const token = /^[a-zA-Z0-9_.-]{1,128}$/;
const sensitive =
  /password|authorization|cookie|secret|credential|token|privatekey/i;
const fields = [
  "source",
  "actor",
  "action",
  "scope",
  "outcome",
  "target",
  "correlation",
] as const;
type Policy = {
  enabled: boolean;
  retentionMs: number;
  attributes: Record<string, "boolean" | "number" | "string">;
};
export async function auditService(
  r: ReturnType<typeof router>,
  db: ReturnType<typeof storage>,
  options: Partial<typeof defaults> = {},
  now = Date.now,
) {
  const l = { ...defaults, ...options };
  if (!Object.values(l).every((n) => Number.isSafeInteger(n) && n > 0))
    throw Error("bad audit settings");
  for (const table of [name, settings])
    await db.migrate({
      name: table,
      scope: "instance",
      version: 1,
      columns: { id: { type: "text" }, data: { type: "json" } },
    });
  const p = {
    connection: crypto.randomUUID(),
    actor: "audit",
    delegation: "",
    shared: new Set<string>(),
    grants: new Set([
      name + ":insert",
      name + ":select",
      name + ":delete",
      settings + ":select",
      settings + ":insert",
      settings + ":update",
    ]),
  };
  const rates = new Map<string, { count: number; until: number }>();
  function allow(ctx: Invocation) {
    if (
      ctx.external ||
      ctx.origin.startsWith("external.") ||
      ctx.caller === "core" ||
      ctx.signal.aborted
    )
      throw Error("denied");
    const time = now();
    let entry = rates.get(ctx.caller);
    if (!entry || entry.until <= time) {
      for (const [k, v] of rates) if (v.until <= time) rates.delete(k);
      entry = { count: 0, until: time + l.windowMs };
      rates.set(ctx.caller, entry);
    }
    if (++entry.count > l.rate) throw Error("rate exceeded");
  }
  function security(
    action: string,
    actor: string | null,
    target: string | null,
    outcome = "success",
  ) {
    const id = crypto.randomUUID();
    return rows.insert({
      id,
      data: JSON.stringify({
        action,
        actor,
        target,
        outcome,
        source: "core",
        version: 1,
        timestamp: now(),
        request: id,
        correlation: crypto.randomUUID(),
      }),
    });
  }
  async function atomic(queries: Query[]) {
    const h = await db.begin(p);
    try {
      for (const q of queries) await db.query(p, q, h);
    } catch (e) {
      await db.finish(p, h, false).catch(() => {});
      throw e;
    }
    await db.finish(p, h, true);
  }
  async function policy(source: string, action: string): Promise<Policy> {
    if (source === "core")
      return { enabled: true, retentionMs: l.mandatoryMs, attributes: {} };
    const [row] = await db.query(
      p,
      policies.select(policies.eq("id", JSON.stringify([source, action]))),
    );
    return row
      ? JSON.parse(String(row.data))
      : { enabled: true, retentionMs: l.optionalMs, attributes: {} };
  }
  function decode(row: Record<string, unknown>): AuditRecord {
    const value = JSON.parse(String(row.data));
    return { ...value, id: row.id, request: value.request ?? row.id };
  }
  async function query(filter: AuditFilter, ctx?: Invocation) {
    if (!record(filter)) throw Error("bad request");
    const limit = filter.limit ?? l.page;
    if (
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > l.page ||
      [filter.from, filter.to].some(
        (n) => n !== undefined && !Number.isSafeInteger(n),
      ) ||
      [...fields, "after" as const].some(
        (k) => filter[k] !== undefined && typeof filter[k] !== "string",
      )
    )
      throw Error("bad request");
    const records: AuditRecord[] = [];
    let after = filter.after ?? "";
    for (;;) {
      const page = await db.query(p, {
        ...rows.select({ column: "id", op: ">", value: after }),
        limit: l.page,
      });
      for (const row of page) {
        const rec = decode(row);
        after = rec.id;
        if (
          ctx &&
          (rec.source !== ctx.caller ||
            rec.source === "core" ||
            (ctx.user !== undefined && rec.actor !== ctx.user))
        )
          continue;
        if (
          rec.timestamp < (filter.from ?? 0) ||
          rec.timestamp > (filter.to ?? Infinity) ||
          fields.some((k) => filter[k] !== undefined && filter[k] !== rec[k])
        )
          continue;
        records.push(rec);
        if (records.length === limit) return { records, after };
      }
      if (page.length < l.page) return { records };
      ctx?.signal.throwIfAborted();
    }
  }
  const offQuery = r.embed("bay.audit.v1.query", async (input, ctx) => {
    allow(ctx);
    if (!record(input)) throw Error("invalid filter");
    return query(input, ctx);
  });
  const offRecord = r.embed("bay.audit.v1.record", async (v, ctx) => {
    allow(ctx);
    if (
      !record(v) ||
      Buffer.byteLength(JSON.stringify(v)) > l.maxBytes ||
      Object.keys(v).some(
        (k) =>
          !["action", "outcome", "target", "scope", "attributes"].includes(k),
      ) ||
      typeof v.action !== "string" ||
      !token.test(v.action) ||
      !v.action.startsWith(ctx.namespace + ".") ||
      sensitive.test(v.action) ||
      typeof v.outcome !== "string" ||
      !["success", "failure", "denial"].includes(v.outcome) ||
      [v.scope, v.target].some(
        (x) => x !== undefined && (typeof x !== "string" || !token.test(x)),
      ) ||
      (v.attributes !== undefined && !record(v.attributes))
    )
      throw Error("invalid report");
    const config = await policy(ctx.caller, v.action);
    if (!config.enabled) return { id: null };
    const attributes = Object.create(null);
    for (const [key, value] of Object.entries(v.attributes ?? {})) {
      if (!Object.hasOwn(config.attributes, key)) continue;
      if (
        typeof value !== config.attributes[key] ||
        (typeof value === "string" && !token.test(value))
      )
        throw Error("bad attribute");
      attributes[key] = value;
    }
    const id = crypto.randomUUID();
    const data = JSON.stringify({
      action: v.action,
      outcome: v.outcome,
      target: v.target,
      scope: v.scope,
      attributes,
      timestamp: now(),
      version: ctx.version,
      source: ctx.caller,
      actor: ctx.user ?? null,
      correlation: ctx.traceId,
      request: ctx.span,
      parent: ctx.parentSpan,
    });
    await db.query(p, rows.insert({ id, data }));
    return { id };
  });
  async function admin(
    op: string,
    v: Record<string, unknown>,
    actor: { role: string; id: string },
  ) {
    if (actor.role !== "Admin") throw Error("denied");
    if (op === "query") return query(v);
    if (op === "export") {
      const page = await query(v);
      await db.query(
        p,
        security("audit.export", actor.id, String(page.records.length)),
      );
      return page.records.map((x) => JSON.stringify(x) + "\n").join("");
    }
    if (op === "policy") {
      const { source, action, attributes, enabled, retentionMs } = v;
      if (
        typeof source !== "string" ||
        source === "core" ||
        !token.test(source) ||
        typeof action !== "string" ||
        !token.test(action) ||
        !record(attributes) ||
        typeof enabled !== "boolean" ||
        typeof retentionMs !== "number" ||
        !Number.isSafeInteger(retentionMs) ||
        retentionMs <= 0 ||
        Object.entries(attributes).some(
          ([k, t]) =>
            sensitive.test(k) ||
            !token.test(k) ||
            typeof t !== "string" ||
            !["number", "boolean", "string"].includes(t),
        )
      )
        throw Error("invalid policy");
      const id = JSON.stringify([source, action]),
        data = JSON.stringify({ attributes, enabled, retentionMs }),
        where = policies.eq("id", id);
      const [prior] = await db.query(p, policies.select(where));
      await atomic([
        prior
          ? policies.update(where, { data })
          : policies.insert({ id, data }),
        security("audit.policy", actor.id, id),
      ]);
      return {};
    }
    if (op === "delete" && typeof v.id === "string") {
      const where = rows.eq("id", v.id),
        [row] = await db.query(p, rows.select(where));
      if (!row) throw Error("missing");
      const item = decode(row);
      if (
        item.timestamp + (await policy(item.source, item.action)).retentionMs >
        now()
      )
        throw Error("retained");
      await atomic([
        rows.delete(where),
        security("audit.delete", actor.id, v.id),
      ]);
      return {};
    }
    throw Error("bad request");
  }
  async function sweep() {
    let after = "";
    for (;;) {
      const page = await query({ after });
      const expired: string[] = [];
      for (const item of page.records)
        if (
          item.timestamp +
            (await policy(item.source, item.action)).retentionMs <=
          now()
        )
          expired.push(item.id);
      if (expired.length)
        await atomic([
          ...expired.map((id) => rows.delete(rows.eq("id", id))),
          security("audit.retention", null, String(expired.length)),
        ]);
      if (!page.after) return;
      after = page.after;
    }
  }
  const timer = setInterval(
    () => void sweep().catch(() => console.warn("Audit retention unavailable")),
    l.sweepMs,
  );
  return {
    admin,
    sweep,
    async event(
      action: string,
      outcome: string,
      actor: string | null,
      target: string | null,
    ) {
      await db.query(p, security(action, actor, target, outcome));
    },
    async failure(action: string, outcome: string, actor: string | null) {
      await db.query(p, security(action, actor, null, outcome));
    },
    close() {
      clearInterval(timer);
      offQuery();
      offRecord();
    },
  };
}
