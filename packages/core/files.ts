import { record, type Query, type Transfer } from "@bay-zero/contracts";
import { table, transfer } from "@bay-zero/sdk";
import { credential } from "./identity";
import type { router } from "./index";
import type { storage } from "./storage";
import type { objectProvider } from "./objects";
type FileRow = {
  id: string;
  owner: string;
  origin: string;
  size: number;
  state: "pending" | "ready" | "deleting";
  due: number;
  readers: string;
};
const files = table<FileRow>("core.files"),
  usage = table<{ id: string; bytes: number }>("core.file_usage");
const audit = table<{ id: string; data: string }>("audit.records");
const defaults = {
  transferMs: 600000,
  sweepMs: 60000,
  userBytes: 1024 ** 3,
  installationBytes: 10 * 1024 ** 3,
  maxReaders: 64,
};
const uuid = /^[a-f0-9-]{36}$/;
const app = /^(external\.)?[a-f0-9-]{36}$/;
export async function fileStorage(
  r: ReturnType<typeof router>,
  db: ReturnType<typeof storage>,
  provider: Awaited<ReturnType<typeof objectProvider>>,
  options: Partial<typeof defaults> = {},
  now = Date.now,
) {
  const limits = { ...defaults, ...options };
  if (!Object.values(limits).every((v) => Number.isSafeInteger(v) && v > 0))
    throw Error("invalid file limits");
  await db.migrate({
    name: "core.files",
    version: 1,
    scope: "instance",
    columns: {
      id: { type: "text" },
      owner: { type: "text" },
      origin: { type: "text" },
      size: { type: "integer" },
      state: { type: "text" },
      due: { type: "integer" },
      readers: { type: "json" },
    },
    indexes: [{ columns: ["due"] }, { columns: ["owner"] }],
  });
  await db.migrate({
    name: "core.file_usage",
    version: 1,
    scope: "instance",
    columns: { id: { type: "text" }, bytes: { type: "integer" } },
  });
  const p = {
    connection: crypto.randomUUID(),
    actor: "files",
    delegation: "",
    shared: new Set<string>(),
    grants: new Set([
      "audit.records:insert",
      ...["core.files", "core.file_usage"].flatMap((n) =>
        ["select", "insert", "update", "delete"].map((k) => n + ":" + k),
      ),
    ]),
  };
  type Run = (q: Query) => ReturnType<typeof db.query>;
  async function transaction(fn: (run: Run) => Promise<void>) {
    const h = await db.begin(p);
    try {
      await fn((q) => db.query(p, q, h));
    } catch (e) {
      await db.finish(p, h, false).catch(() => {});
      throw e;
    }
    await db.finish(p, h, true);
  }
  async function charge(run: Run, f: FileRow, delta: number) {
    for (const [id, max] of [
      ["user." + f.owner, limits.userBytes],
      ["app." + f.origin, limits.installationBytes],
    ] as const) {
      const where = usage.eq("id", id),
        [row] = await run(usage.select(where));
      const bytes = Number(row?.bytes ?? 0) + delta;
      if (
        !Number.isSafeInteger(bytes) ||
        bytes < 0 ||
        (delta > 0 && bytes > max)
      )
        throw Error("quota");
      await run(
        row ? usage.update(where, { bytes }) : usage.insert({ id, bytes }),
      );
    }
  }
  function log(f: FileRow, action: string, caller: string) {
    return audit.insert({
      id: crypto.randomUUID(),
      data: JSON.stringify({
        action,
        actor: f.owner,
        target: f.id,
        caller,
        source: "core",
        version: 1,
        timestamp: now(),
        outcome: "success",
        correlation: crypto.randomUUID(),
      }),
    });
  }
  async function ticket(f: FileRow, method: "PUT" | "GET"): Promise<Transfer> {
    const token = credential(),
      expires = method === "GET" ? now() + limits.transferMs : f.due;
    const { url } = await provider.execute({
      op: "prepare",
      id: f.id,
      method,
      token,
      expires,
      size: f.size,
    });
    if (!url) throw Error("unavailable");
    const endpoint = new URL(url);
    if (
      (provider.origin
        ? endpoint.origin !== provider.origin
        : endpoint.protocol !== "http:" || endpoint.hostname !== "127.0.0.1") ||
      endpoint.pathname !== "/objects/" + f.id
    )
      throw Error("bad endpoint");
    return { id: f.id, size: f.size, url, token, expires };
  }
  let switching = false,
    reserving = 0;
  async function selectStore(save: () => Promise<void>) {
    if (switching || reserving) throw Error("busy");
    switching = true;
    try {
      if ((await db.query(p, { ...files.select(), limit: 1 })).length)
        throw Error("migration required");
      await save();
    } catch (e) {
      if (!(e instanceof Error && e.message === "unknown commit outcome"))
        switching = false;
      throw e;
    }
  }
  async function upload(owner: string, origin: string, size: number) {
    if (!Number.isSafeInteger(size) || size < 0 || size > provider.maxBytes)
      throw Error("bad size");
    const f: FileRow = {
      id: crypto.randomUUID(),
      owner,
      origin,
      size,
      state: "pending",
      due: now() + limits.transferMs,
      readers: "[]",
    };
    await transaction(async (run) => {
      await charge(run, f, size);
      await run(files.insert(f));
    });
    return ticket(f, "PUT");
  }
  const busy = new Set<string>();
  async function exclusive<T>(id: string, fn: (f: FileRow) => Promise<T>) {
    if (!uuid.test(id) || busy.has(id)) throw Error("unavailable");
    busy.add(id);
    try {
      const [row] = await db.query(p, files.select(files.eq("id", id)));
      if (!row) throw Error("unavailable");
      return await fn(row as FileRow);
    } finally {
      busy.delete(id);
    }
  }
  async function purge(f: FileRow) {
    await provider.execute({ op: "delete", id: f.id });
    await transaction(async (run) => {
      await charge(run, f, -f.size);
      await run(files.delete(files.eq("id", f.id)));
    });
  }
  async function handle(
    action: string,
    body: Record<string, unknown>,
    user: string,
    caller?: string,
  ) {
    if (!user || (caller !== undefined && !app.test(caller)))
      throw Error("denied");
    if (action === "upload" && caller) {
      if (switching) throw Error("restart required");
      reserving++;
      try {
        return await upload(user, caller, body.size as number);
      } finally {
        reserving--;
      }
    }
    if (action === "list" && !caller) {
      const offset = body.offset ?? 0;
      return db.query(p, {
        ...files.select({
          op: "and",
          terms: [files.eq("owner", user), files.eq("state", "ready")],
        }),
        offset: offset as number,
        columns: ["id", "size", "origin", "readers"],
      });
    }
    if (typeof body.id !== "string") throw Error("bad id");
    return exclusive(body.id, async (f) => {
      if (f.owner !== user) throw Error("denied");
      const readers = new Set<string>(JSON.parse(f.readers));
      const original = caller === f.origin;
      if (caller && !original && !readers.has(caller)) throw Error("denied");
      const where = files.eq("id", f.id),
        meta = { id: f.id, size: f.size };
      if (
        action === "confirm" &&
        original &&
        f.state === "pending" &&
        f.due > now()
      ) {
        const result = await provider.execute({ op: "stat", id: f.id });
        if (result.size !== f.size || f.due <= now()) throw Error("incomplete");
        await db.query(
          p,
          files.update(where, { state: "ready", due: Number.MAX_SAFE_INTEGER }),
        );
        return meta;
      }
      if (f.state !== "ready") throw Error("unavailable");
      if (action === "download") return ticket(f, "GET");
      if (action === "metadata") return meta;
      if (action === "delete" && (!caller || original)) {
        await transaction(async (run) => {
          await run(files.update(where, { state: "deleting", due: now() }));
          await run(log(f, "files.delete", caller ?? "owner"));
        });
        await purge(f);
        return null;
      }
      if (!caller && (action === "grant" || action === "revoke")) {
        const target = body.installation;
        if (
          typeof target !== "string" ||
          !app.test(target) ||
          target === f.origin
        )
          throw Error("invalid target");
        if (action === "grant") readers.add(target);
        else {
          readers.delete(target);
          await provider.execute({ op: "invalidate", id: f.id });
        }
        if (readers.size > limits.maxReaders) throw Error("too many readers");
        await transaction(async (run) => {
          await run(
            files.update(where, { readers: JSON.stringify([...readers]) }),
          );
          await run(log(f, "files." + action, target));
        });
        return null;
      }
      throw Error("denied");
    });
  }
  const unbind = ["upload", "confirm", "metadata", "download", "delete"].map(
    (action) =>
      r.embed(
        "bay.files.v1." + action,
        async (input, ctx) => {
          if (!ctx.user || !record(input) || ctx.signal.aborted)
            throw Error("denied");
          return handle(action, input, ctx.user, ctx.origin);
        },
        (input) =>
          record(input) &&
          Object.keys(input).length === 1 &&
          (action === "upload"
            ? Number.isSafeInteger(input.size)
            : typeof input.id === "string" && uuid.test(input.id)),
      ),
  );
  let sweeping = false;
  async function reconcile() {
    if (sweeping) return;
    sweeping = true;
    try {
      const rows = await db.query(
        p,
        files.select({ column: "due", op: "<=", value: now() }),
      );
      for (const row of rows)
        await exclusive(String(row.id), async (f) => {
          if (f.state !== "ready" && f.due <= now()) await purge(f);
        }).catch(() => console.warn("File cleanup deferred"));
    } finally {
      sweeping = false;
    }
  }
  await reconcile();
  const timer = setInterval(
    () =>
      void reconcile().catch(() =>
        console.warn("File reconciliation unavailable"),
      ),
    limits.sweepMs,
  );
  return {
    handle,
    async attachment(id: string, user: string, signal: AbortSignal) {
      const ticket = (await handle("download", { id }, user)) as Transfer;
      const response = await transfer(ticket, undefined, signal);
      return new Response(response.body, {
        headers: {
          "Content-Type": "application/octet-stream",
          "Content-Disposition": 'attachment; filename="' + ticket.id + '"',
          "Content-Length": String(ticket.size),
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
        },
      });
    },
    selectStore,
    reconcile,
    close() {
      clearInterval(timer);
      for (const off of unbind) off();
    },
  };
}
