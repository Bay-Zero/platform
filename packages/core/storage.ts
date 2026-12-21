import { providerCommand } from "./executable";
import { logical } from "./recovery/logical";
import {
  execute,
  codes,
  type Schema,
  type Command,
  type Query,
  type Value,
  type Filter,
  type DatabaseApi,
  type Client,
  type Column,
} from "@bay-zero/contracts";
import { connect, RpcError } from "@bay-zero/sdk";
import type { router } from "./index";
export interface Principal {
  connection: string;
  actor: string;
  delegation: string;
  grants: Set<string>;
  shared: Set<string>;
}
const policy = {
  startupMs: 5000,
  perConnection: 2,
  capacity: 8,
  idleMs: 5000,
  totalMs: 15000,
  pageSize: 100,
};
type Policy = typeof policy;
function valid(type: Column, value: Value) {
  switch (type) {
    case "integer":
    case "timestamp":
      return Number.isSafeInteger(value);
    case "double":
      return Number.isFinite(value);
    case "boolean":
      return typeof value === "boolean";
    case "text":
      return typeof value === "string";
    case "bytes":
      return (
        typeof value === "string" &&
        Buffer.from(value, "base64").toString("base64") === value
      );
    case "json":
      if (typeof value !== "string") return false;
      JSON.parse(value);
      return true;
  }
}
function checkSchema(s: Schema) {
  if (
    !/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/.test(s.name) ||
    !Number.isSafeInteger(s.version) ||
    !["user", "instance", "shared"].includes(s.scope) ||
    s.columns.id?.type !== "text" ||
    s.columns.id.nullable
  )
    throw Error("invalid schema");
  if (s.name.length > 48 || Object.keys(s.columns).some((k) => k.length > 48))
    throw Error("identifier too long");
  for (const index of s.indexes ?? [])
    if (
      !index.columns.length ||
      index.columns.some((k) => !Object.hasOwn(s.columns, k))
    )
      throw Error("invalid index");
  for (const [key, c] of Object.entries(s.columns))
    if (
      !/^[a-z][a-z0-9_]*$/.test(key) ||
      key === "scope" ||
      ![
        "integer",
        "timestamp",
        "double",
        "boolean",
        "text",
        "bytes",
        "json",
      ].includes(c.type)
    )
      throw Error("invalid column");
}
export function storage(
  client: Client<DatabaseApi>,
  options: Partial<Policy> = {},
) {
  const limits = { ...policy, ...options };
  if (!Object.values(limits).every((n) => Number.isSafeInteger(n) && n > 0))
    throw Error("invalid storage limits");
  const schemas = new Map<string, Schema>();
  const handles = new Map<
    string,
    {
      owner: string;
      connection: string;
      checks: Set<string>;
      busy: boolean;
      timer: Timer;
      deadline: number;
    }
  >();
  let frozen = false,
    writes = 0;
  async function send(command: Command) {
    if (
      command.op === "usage" ||
      (command.op === "query" && command.plan.query.action === "select")
    )
      return raw(command);
    if (frozen) throw Error("storage quiesced");
    writes++;
    try {
      return await raw(command);
    } finally {
      writes--;
    }
  }
  async function raw(command: Command) {
    const result = await client.call(execute, { command }).catch(() => {
      throw Error(
        command.op === "commit"
          ? "unknown commit outcome"
          : "database unavailable",
      );
    });
    if (!result.ok) throw Error(result.reason);
    return result.rows;
  }
  function forget(id: string) {
    const h = handles.get(id);
    if (h) clearTimeout(h.timer);
    handles.delete(id);
  }
  const owner = (p: Principal) =>
    JSON.stringify([p.connection, p.actor, p.delegation]);
  function get(p: Principal, id: string) {
    const h = handles.get(id);
    if (!h || h.owner !== owner(p)) throw Error("invalid handle");
    if (h.busy) throw Error("transaction busy");
    return h;
  }
  function authorize(p: Principal, table: string, action: string) {
    const s = schemas.get(table);
    if (!s || !p.grants.has(table + ":" + action)) throw Error("denied");
    const scope =
      s.scope === "user"
        ? [p.actor]
        : s.scope === "instance"
          ? ["instance"]
          : [...p.shared];
    if (!scope.length || !scope.every(Boolean)) throw Error("denied");
    return { s, scope };
  }
  function checkPrior(p: Principal, checks: Set<string>) {
    for (const check of checks) {
      const [table, action, prior] = JSON.parse(check);
      const { scope } = authorize(p, table, action);
      if (!prior.every((x: string) => scope.includes(x))) throw Error("denied");
    }
  }
  return {
    pageSize: limits.pageSize,
    async exclusive<T>(fn: (io: ReturnType<typeof logical>) => Promise<T>) {
      if (frozen || writes || handles.size) throw Error("storage busy");
      frozen = true;
      try {
        return await fn(logical(raw, checkSchema));
      } finally {
        frozen = false;
      }
    },
    async setQuota(owner: string, total: number, perUser: number) {
      if (
        !/^[a-zA-Z0-9_-]+$/.test(owner) ||
        ![total, perUser].every((n) => Number.isSafeInteger(n) && n >= 0)
      )
        throw Error("invalid quota");
      await send({ op: "limits", owner, total, perUser });
    },
    async usage(owner: string, subject = "") {
      return Number(
        (await send({ op: "usage", owner, subject }))[0]?.used ?? 0,
      );
    },
    async migrate(s: Schema) {
      checkSchema(s);
      if (
        s.installation !== undefined &&
        !/^[a-zA-Z0-9_-]+$/.test(s.installation)
      )
        throw Error("invalid installation");
      for (const fk of s.foreignKeys ?? [])
        if (
          s.columns[fk.column]?.type !== "text" ||
          schemas.get(fk.table)?.scope !== s.scope ||
          schemas.get(fk.table)?.installation !== s.installation ||
          fk.table.split(".")[0] !== s.name.split(".")[0]
        )
          throw Error("invalid foreign key");

      await send({ op: "migrate", schema: s });
      schemas.set(s.name, structuredClone(s));
    },
    async begin(p: Principal) {
      if (
        handles.size >= limits.capacity ||
        [...handles.values()].filter((h) => h.connection === p.connection)
          .length >= limits.perConnection
      )
        throw Error("capacity");
      const handle = crypto.randomUUID();
      const h = {
        owner: owner(p),
        connection: p.connection,
        checks: new Set<string>(),
        busy: true,
        deadline: performance.now() + limits.totalMs,
        timer: setTimeout(
          () => forget(handle),
          Math.min(limits.totalMs, limits.idleMs),
        ),
      };
      handles.set(handle, h);
      try {
        await send({
          op: "begin",
          handle,
          idleMs: limits.idleMs,
          totalMs: limits.totalMs,
        });
        h.busy = false;
        return handle;
      } catch (e) {
        forget(handle);
        throw e;
      }
    },
    async query(
      p: Principal,
      q: Query,
      handle?: string,
      deletion?: import("./index").Invocation,
    ) {
      const h = handle !== undefined ? get(p, handle) : undefined;
      if (h) checkPrior(p, h.checks);
      if (!["select", "insert", "update", "delete"].includes(q.action))
        throw Error("invalid action");
      const { s, scope } = authorize(p, q.table, q.action);
      const scopes: Record<string, string[]> = { [q.table]: scope };
      function column(k: string, schema = s) {
        if (!Object.hasOwn(schema.columns, k)) throw Error("unknown column");
        return schema.columns[k]!;
      }
      function filter(f: Filter, depth = 0) {
        if (depth > 32) throw Error("filter too deep");
        if ("terms" in f) {
          if (!["and", "or"].includes(f.op) || !f.terms.length)
            throw Error("invalid filter");
          f.terms.forEach((t) => filter(t, depth + 1));
        } else {
          const c = column(f.column);
          if (
            !["=", "!=", "<", ">", "<=", ">="].includes(f.op) ||
            (f.value === null
              ? !["=", "!="].includes(f.op)
              : !valid(c.type, f.value))
          )
            throw Error("invalid filter");
        }
      }
      if (q.where) filter(q.where);
      if (q.columns) {
        if (
          !Array.isArray(q.columns) ||
          q.action !== "select" ||
          !q.columns.length
        )
          throw Error("invalid projection");
        for (const k of q.columns) column(k);
      }
      if (q.join) {
        const other = authorize(p, q.join.table, "select");
        if (
          q.action !== "select" ||
          !["inner", "left"].includes(q.join.kind) ||
          column(q.join.left).type !== column(q.join.right, other.s).type
        )
          throw Error("invalid join");
        scopes[q.join.table] = other.scope;
      }
      if (q.action === "insert" || q.action === "update") {
        if (
          !q.values ||
          !Object.keys(q.values).length ||
          (q.action === "insert" && scope.length !== 1)
        )
          throw Error("invalid write");
        for (const [k, v] of Object.entries(q.values)) {
          const c = column(k);
          if (
            (k === "id" && q.action === "update") ||
            (v === null ? !c.nullable : !valid(c.type, v))
          )
            throw Error("invalid value");
        }
      }
      if (q.action === "select") {
        const limit = q.limit ?? limits.pageSize;
        if (
          !Number.isSafeInteger(limit) ||
          limit < 1 ||
          limit > limits.pageSize ||
          !Number.isSafeInteger(q.offset ?? 0) ||
          (q.offset ?? 0) < 0
        )
          throw Error("invalid page");
        q = { ...q, limit };
      }
      if (h) {
        h.busy = true;
        h.checks.add(JSON.stringify([q.table, q.action, scope]));
        if (q.join)
          h.checks.add(
            JSON.stringify([q.join.table, "select", scopes[q.join.table]]),
          );
      }
      try {
        const rows = await send({
          op: "query",
          plan: { query: q, scopes },
          ...(handle && { handle }),
        });
        if (deletion && handle && q.action === "delete") {
          const data = JSON.stringify({
            source: "core",
            version: 1,
            actor: deletion.user ?? null,
            action: "storage.delete",
            target: q.table,
            scope: deletion.caller,
            timestamp: Date.now(),
            outcome: "success",
            request: deletion.span,
            correlation: deletion.traceId,
            parent: deletion.parentSpan,
          });
          await send({
            op: "query",
            handle,
            plan: {
              query: {
                table: "audit.records",
                action: "insert",
                values: { id: crypto.randomUUID(), data },
              },
              scopes: { "audit.records": ["instance"] },
            },
          });
        }
        if (h && handle) {
          clearTimeout(h.timer);
          h.timer = setTimeout(
            () => forget(handle),
            Math.min(limits.idleMs, h.deadline - performance.now()),
          );
        }
        for (const row of rows) {
          delete row.scope;
          for (const k of Object.keys(row)) {
            const col =
              k.startsWith("joined.") && q.join
                ? schemas.get(q.join.table)?.columns[k.slice(7)]
                : s.columns[k];
            if (col?.type === "boolean" && row[k] !== null)
              row[k] = Boolean(row[k]);
          }
        }
        return rows;
      } catch (e) {
        if (handle) forget(handle);
        throw e;
      } finally {
        if (h) h.busy = false;
      }
    },
    async finish(p: Principal, handle: string, commit: boolean) {
      const h = get(p, handle);
      if (commit) checkPrior(p, h.checks);
      forget(handle);
      await send({ op: commit ? "commit" : "rollback", handle });
    },
    async disconnect(connection: string) {
      await Promise.all(
        [...handles]
          .filter(([, h]) => h.connection === connection)
          .map(([handle]) => {
            forget(handle);
            return send({ op: "rollback", handle });
          }),
      );
    },
  };
}
export async function bootstrap(
  r: ReturnType<typeof router>,
  path: string,
  options: Partial<Policy> = {},
) {
  const kind = /^postgres(ql)?:\/\//.test(path) ? "postgres" : "sqlite";
  const token = r.issue({
    name: kind,
    provides: new Set([execute]),
    grants: new Set(),
  });
  const core = r.issue({
    name: "storage",
    provides: new Set(),
    grants: new Set([execute]),
  });
  const child = Bun.spawn(providerCommand(kind), {
    stdin: "pipe",
    env: { BUN_CONFIG_NO_LOAD_ENV: "1" },
  });
  child.stdin.write(
    JSON.stringify({
      token,
      url: r.url,
      path,
      capacity: options.capacity ?? policy.capacity,
    }),
  );
  child.stdin.end();
  const client = connect<DatabaseApi>(r.url, core);
  async function close() {
    client.close();
    r.revoke(core);
    r.revoke(token);
    child.kill();
    await child.exited;
  }
  try {
    const deadline =
      performance.now() + (options.startupMs ?? policy.startupMs);
    while (!r.has(execute) || !client.ready) {
      if (child.exitCode !== null || performance.now() > deadline)
        throw Error("database startup failed");
      await Bun.sleep(5);
    }
    return { db: storage(client, options), close };
  } catch (e) {
    await close();
    throw e;
  }
}

// Resolve grants from authenticated Core state for every call. Never read a
// principal or connection identifier from the caller's payload.
async function boundary<T>(action: () => Promise<T>) {
  try {
    return await action();
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    switch (error.message) {
      case "unknown commit outcome":
        throw new RpcError(codes.uncertain);
      case "quota":
        throw new RpcError(codes.quota);
      case "capacity":
      case "transaction busy":
        throw new RpcError(codes.busy);
      case "denied":
      case "invalid handle":
        throw new RpcError(codes.denied);
      case "database unavailable":
        throw new RpcError(codes.unavailable);
      case "expired":
        throw new RpcError(codes.expired);
      case "conflict":
        throw new RpcError(codes.conflict);
      default:
        throw error;
    }
  }
}
export function exposeStorage(
  r: ReturnType<typeof router>,
  db: ReturnType<typeof storage>,
  resolve: (
    caller: string,
    ctx: import("./index").Invocation,
  ) => Omit<Principal, "connection">,
  onError: (e: unknown) => void,
) {
  const principal = (ctx: import("./index").Invocation) => ({
    ...resolve(ctx.caller, ctx),
    connection: ctx.connection,
  });
  r.onDisconnect((connection) => {
    db.disconnect(connection).catch(onError);
  });
  r.embed("bay.storage.v1.begin", async (_, ctx) =>
    boundary(() => db.begin(principal(ctx))),
  );
  r.embed("bay.storage.v1.query", async (params, ctx) => {
    const { query, handle } = params as { query: Query; handle?: string };
    if (handle !== undefined && (!handle || typeof handle !== "string"))
      throw Error("invalid handle");
    return boundary(async () => {
      const actor = principal(ctx);
      if (query.action !== "delete") return db.query(actor, query, handle);
      const h = handle ?? (await db.begin(actor));
      try {
        const result = await db.query(actor, query, h, ctx);
        if (!handle) await db.finish(actor, h, true);
        return result;
      } catch (e) {
        if (!handle) await db.finish(actor, h, false).catch(() => {});
        throw e;
      }
    });
  });
  for (const op of ["commit", "rollback"])
    r.embed("bay.storage.v1." + op, async (params, ctx) => {
      const { handle } = params as { handle: string };
      await boundary(() => db.finish(principal(ctx), handle, op === "commit"));
      return null;
    });
}
