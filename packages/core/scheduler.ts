import type { JobStatus, JobRequest, Query } from "@bay-zero/contracts";
import { table } from "@bay-zero/sdk";
import type { storage } from "./storage";
export type Authority = {
  trace?: { traceId: string; parent: string };
  origin: string;
  user?: string;
  chain?: string[];
};
export type Job = JobStatus &
  Authority &
  Required<JobRequest> & {
    target: string;
    key: string;
    lease: number;
    source: "jobs" | "notifications";
  };
export type Work = {
  check: (j: Job) => Promise<"ready" | "pause" | "revoke">;
  run: (j: Job, signal: AbortSignal) => Promise<void | "failed">;
};
const defaults = {
  leaseMs: 60000,
  renewMs: 20000,
  pollMs: 1000,
  parallel: 2,
  perTarget: 1,
  candidateLimit: 32,
  maxWrites: 64,
  maxAttempts: 3,
  backoffMs: 1000,
  maxBackoffMs: 60000,
  pageSize: 8,
  maxBytes: 65536,
  timeoutMs: 15000,
  maxTimeoutMs: 60000,
};
const never = Number.MAX_SAFE_INTEGER;
const name = "core.jobs",
  jobs = table<{ id: string; due: number; data: string }>(name);
export async function scheduler(
  db: ReturnType<typeof storage>,
  work: Work,
  options: Partial<typeof defaults> = {},
  now = Date.now,
) {
  const l = { ...defaults, ...options };
  if (
    !Object.values(l).every((n) => Number.isSafeInteger(n) && n > 0) ||
    l.renewMs >= l.leaseMs ||
    l.timeoutMs > l.maxTimeoutMs
  )
    throw Error("invalid limits");
  await db.migrate({
    name,
    version: 1,
    scope: "instance",
    columns: {
      id: { type: "text" },
      due: { type: "integer" },
      data: { type: "json" },
    },
    indexes: [{ columns: ["due"] }],
  });
  const p = {
    connection: crypto.randomUUID(),
    actor: "jobs",
    delegation: "",
    shared: new Set<string>(),
    grants: new Set(["insert", "update", "select"].map((k) => name + ":" + k)),
  };
  const running = new Map<
    string,
    { target: string; controller: AbortController; done: Promise<void> }
  >();
  async function get(id: string, h?: string): Promise<Job> {
    const [row] = await db.query(p, jobs.select(jobs.eq("id", id)), h);
    if (!row) throw Error("unknown job");
    return JSON.parse(String(row.data));
  }
  // Serialize metadata commits only. No handler or authorization call holds this queue.
  let tail = Promise.resolve(),
    writers = 0;
  async function write<T>(task: () => Promise<T>) {
    if (writers >= l.maxWrites) throw Error("scheduler busy");
    writers++;
    const next = tail.then(task);
    tail = next.then(
      () => {},
      () => {},
    );
    try {
      return await next;
    } finally {
      writers--;
    }
  }
  function mutate(id: string, fn: (j: Job) => void) {
    return write(async () => {
      const h = await db.begin(p);
      let job: Job;
      try {
        job = await get(id, h);
        fn(job);
        await db.query(
          p,
          jobs.update(jobs.eq("id", id), {
            due: job.due,
            data: JSON.stringify(job),
          }),
          h,
        );
      } catch (e) {
        await db.finish(p, h, false).catch(() => {});
        throw e;
      }
      await db.finish(p, h, true);
      return job;
    });
  }
  function prepare(
    ctx: Authority,
    target: string,
    req: JobRequest,
    source: Job["source"] = "jobs",
  ) {
    const id = crypto.randomUUID(),
      at = req.at ?? now(),
      everyMs = req.everyMs ?? 0,
      priority = req.priority ?? 0,
      timeoutMs = req.timeoutMs ?? l.timeoutMs,
      retry = req.retry ?? false,
      opportunistic = req.opportunistic ?? false;
    if (
      ![at, everyMs, priority, timeoutMs].every(Number.isSafeInteger) ||
      at < 0 ||
      at >= never ||
      everyMs < 0 ||
      everyMs > never - at ||
      typeof opportunistic !== "boolean" ||
      typeof retry !== "boolean" ||
      timeoutMs <= 0 ||
      timeoutMs > l.maxTimeoutMs ||
      Buffer.byteLength(JSON.stringify(req)) > l.maxBytes
    )
      throw Error("bad schedule");
    const job: Job = {
      ...ctx,
      target,
      id,
      at,
      method: req.method,
      args: req.args,
      source,
      priority,
      opportunistic,
      retry,
      everyMs,
      timeoutMs,
      state: "pending",
      due: at,
      attempts: 0,
      lease: 0,
      key: crypto.randomUUID(),
    };
    return {
      id,
      insert: jobs.insert({ id, due: at, data: JSON.stringify(job) }),
    };
  }
  async function add(ctx: Authority, target: string, req: JobRequest) {
    const { id, insert } = prepare(ctx, target, req);
    await write(() => db.query(p, insert));
    return { id };
  }
  function owned(j: Job, ctx: Authority) {
    if (j.source !== "jobs" || j.user !== ctx.user || j.origin !== ctx.origin)
      throw Error("denied");
  }
  function status({
    id,
    state,
    due,
    attempts,
    attempt,
    lastUnknown,
  }: Job): JobStatus {
    return {
      id,
      state,
      due,
      attempts,
      ...(attempt && { attempt }),
      ...(lastUnknown && { lastUnknown }),
    };
  }
  async function inspect(id: string, ctx: Authority, cancel = false) {
    if (!cancel) {
      const j = await get(id);
      owned(j, ctx);
      return status(j);
    }
    const j = await mutate(id, (j) => {
      owned(j, ctx);
      if (j.due !== never) {
        j.state = j.state === "running" ? "unknown" : "cancelled";
        j.due = never;
      }
    });
    running.get(id)?.controller.abort();
    return status(j);
  }
  function held(j: Job, attempt: string) {
    if (j.state !== "running" || j.attempt !== attempt || j.lease <= now())
      throw Error("lease lost");
  }
  function uncertain(j: Job) {
    if (j.attempt) j.lastUnknown = j.attempt;
    if (j.retry && j.attempts < l.maxAttempts) {
      j.state = "pending";
      j.due =
        now() + Math.min(l.maxBackoffMs, l.backoffMs * 2 ** (j.attempts - 1));
    } else {
      j.state = "unknown";
      j.due = never;
    }
  }
  async function execute(job: Job, controller: AbortController) {
    const attempt = job.attempt!;
    let renewing = false;
    const timer = setInterval(async () => {
      if (renewing) return;
      renewing = true;
      try {
        await mutate(job.id, (j) => {
          held(j, attempt);
          j.due = j.lease = now() + l.leaseMs;
        });
      } catch {
        controller.abort();
      } finally {
        renewing = false;
      }
    }, l.renewMs);
    const deadline = setTimeout(() => controller.abort(), job.timeoutMs);
    let ok = false,
      failed = false;
    try {
      failed = (await work.run(job, controller.signal)) === "failed";
      ok = !controller.signal.aborted;
    } catch {
    } finally {
      clearTimeout(deadline);
      clearInterval(timer);
    }
    await mutate(job.id, (j) => {
      held(j, attempt);
      if (!ok) return uncertain(j);
      if (failed) {
        j.state = "failed";
        j.due = never;
        return;
      }
      j.state = "complete";
      j.due = never;
      if (ok && j.everyMs) {
        j.at = j.due =
          j.at +
          (1 + Math.floor(Math.max(0, now() - j.at) / j.everyMs)) * j.everyMs;
        j.state = "pending";
        j.key = crypto.randomUUID();
        j.attempts = 0;
      }
    });
  }
  let ticking = false,
    closed = false;
  async function tick() {
    if (ticking || closed) return;
    ticking = true;
    try {
      const candidates: Job[] = [];
      const cutoff = now();
      let cursor = "";
      for (;;) {
        if (closed) return;
        const q: Query = jobs.select({
          op: "and",
          terms: [
            { column: "due", op: "<=", value: cutoff },
            { column: "id", op: ">", value: cursor },
          ],
        });
        const rows = await db.query(p, { ...q, limit: l.pageSize });
        if (!rows.length) break;
        for (const row of rows) {
          cursor = String(row.id);
          const j: Job = JSON.parse(String(row.data));
          if (running.has(j.id)) continue;
          if (j.state === "running") {
            await mutate(j.id, (current) => {
              if (current.state === "running" && current.lease <= now()) {
                uncertain(current);
              }
            });
            continue;
          }
          candidates.push(j);
        }
        candidates.sort((a, b) => b.priority - a.priority || a.due - b.due);
        candidates.length = Math.min(candidates.length, l.candidateLimit);
      }
      for (const job of candidates) {
        if (closed || running.size >= l.parallel) break;
        const full =
          [...running.values()].filter((x) => x.target === job.target).length >=
          l.perTarget;
        if (full) continue;
        const result = await work.check(job);
        if (closed) break;
        const attempt = crypto.randomUUID();
        const claimed = await mutate(job.id, (j) => {
          if (j.due > cutoff || !["pending", "paused"].includes(j.state))
            return;
          if (result !== "ready") {
            j.state = result === "pause" ? "paused" : "revoked";
            j.due = result === "pause" ? now() + l.pollMs : never;
            return;
          }
          j.state = "running";
          j.attempt = attempt;
          j.attempts++;
          j.due = j.lease = now() + l.leaseMs;
        });
        if (
          closed ||
          claimed.state !== "running" ||
          claimed.attempt !== attempt
        )
          continue;
        const controller = new AbortController();
        const done = execute(claimed, controller)
          .catch(() => console.warn("Job outcome pending lease reconciliation"))
          .finally(() => running.delete(job.id));
        running.set(job.id, { target: job.target, controller, done });
      }
    } finally {
      ticking = false;
    }
  }
  const timer = setInterval(
    () => void tick().catch(() => console.warn("Scheduler unavailable")),
    l.pollMs,
  );
  return {
    add,
    prepare,
    inspect,
    tick,
    get,
    async drain() {
      await Promise.all([...running.values()].map((x) => x.done));
    },
    async close() {
      closed = true;
      clearInterval(timer);
      while (ticking) await Bun.sleep(5);
      for (const x of running.values()) x.controller.abort();
      await this.drain();
    },
  };
}
