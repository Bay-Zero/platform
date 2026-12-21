import { methodPattern, record, type JobRequest } from "@bay-zero/contracts";
import { connect } from "@bay-zero/sdk";
import { headroom } from "./capacity";
import { scheduler, type Authority, type Work } from "./scheduler";
import type { router, Invocation } from "./index";
import type { storage } from "./storage";
import type { Installation } from "./registry";
const enqueue = "bay.jobs.v1.enqueue";
type Access = {
  list(): Promise<Installation[]>;
  active(user: string): Promise<boolean>;
  jobGrants(origin: string, user?: string): Promise<string[] | undefined>;
};
function authority(ctx: Invocation): Authority {
  return {
    origin: ctx.origin,
    trace: { traceId: ctx.traceId, parent: ctx.span },
    chain: ctx.chain,
    ...(ctx.user && { user: ctx.user }),
  };
}
function valid(value: unknown): value is JobRequest {
  return (
    record(value) &&
    typeof value.method === "string" &&
    methodPattern.test(value.method) &&
    record(value.args) &&
    Object.keys(value).every((k) =>
      [
        "method",
        "args",
        "priority",
        "at",
        "everyMs",
        "opportunistic",
        "timeoutMs",
        "retry",
      ].includes(k),
    )
  );
}
export async function jobService(
  r: ReturnType<typeof router>,
  db: ReturnType<typeof storage>,
  access: Access,
  options: Parameters<typeof scheduler>[2] = {},
  delivery?: Work,
) {
  const capacity = headroom();
  async function resolve(ctx: Authority, method: string, target?: string) {
    if (ctx.user && !(await access.active(ctx.user))) return;
    const items = await access.list();
    const matches = items.filter(
      (i) =>
        (target ? i.id === target : i.active) &&
        i.manifest.kind !== "provider" &&
        i.manifest.capabilities.includes(method) &&
        i.manifest.jobs?.includes(method),
    );
    const item = matches[0];
    if (!item || matches.length !== 1) return;
    let paused = !item.active;
    let allowed: string[] | undefined;
    for (const id of new Set([ctx.origin, ...(ctx.chain ?? [])])) {
      const source = items.find((i) => i.id === id);
      const grants = id.startsWith("external.")
        ? await access.jobGrants(id, ctx.user)
        : source?.grants;
      if (!grants?.includes(enqueue) || !grants.includes(method)) return;
      if (source && !source.active) paused = true;
      allowed = allowed
        ? allowed.filter((k: string) => grants.includes(k))
        : grants;
    }
    return { item, paused, grants: new Set(allowed) };
  }
  const work: Work = {
    async check(j) {
      if (j.source === "notifications")
        return delivery ? delivery.check(j) : "pause";
      const resolved = await resolve(j, j.method, j.target);
      if (
        !resolved ||
        (j.retry && !resolved.item.manifest.idempotent?.includes(j.method))
      )
        return "revoke";
      if (
        resolved.paused ||
        !r.ready(j.target, j.method) ||
        (j.opportunistic && !(await capacity(j.target, resolved.item.budget)))
      )
        return "pause";
      return "ready";
    },
    async run(j, signal) {
      if (j.source === "notifications") {
        if (!delivery) throw Error();
        return delivery.run(j, signal);
      }
      const approved = await resolve(j, j.method, j.target);
      if (
        !approved ||
        approved.paused ||
        (j.retry && !approved.item.manifest.idempotent?.includes(j.method))
      )
        throw Error("revoked");
      const token = r.issue({
        name: "core.jobs",
        ...(j.trace && { trace: j.trace }),
        dispatch: { target: j.target, origin: j.origin },
        provides: new Set(),
        grants: approved.grants,
        ...(j.user && { user: j.user }),
      });
      const client = connect(r.url, token);
      try {
        while (!client.ready) {
          signal.throwIfAborted();
          await Bun.sleep(5);
        }
        await client.call(
          j.method,
          { jobId: j.id, attempt: j.attempt, key: j.key, args: j.args },
          { signal, timeoutMs: j.timeoutMs },
        );
      } finally {
        client.close();
        r.revoke(token);
      }
    },
  };
  const queue = await scheduler(db, work, options);
  const off = [
    r.embed(
      enqueue,
      async (input, ctx) => {
        if (!valid(input)) throw Error("bad job");
        const owner = authority(ctx),
          resolved = await resolve(owner, input.method);
        if (
          !resolved ||
          resolved.paused ||
          (input.retry &&
            !resolved.item.manifest.idempotent?.includes(input.method))
        )
          throw Error("denied");
        return queue.add(owner, resolved.item.id, input);
      },
      valid,
    ),
  ];
  for (const op of ["status", "cancel"])
    off.push(
      r.embed(
        "bay.jobs.v1." + op,
        async (input, ctx) => {
          if (!record(input) || typeof input.id !== "string")
            throw Error("invalid id");
          return queue.inspect(input.id, authority(ctx), op === "cancel");
        },
        (input) =>
          record(input) &&
          typeof input.id === "string" &&
          Object.keys(input).length === 1,
      ),
    );
  return {
    queue,
    async close() {
      for (const f of off) f();
      await queue.close();
    },
  };
}
