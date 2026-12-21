import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { realpath as canonical, readFile, stat } from "node:fs/promises";
import { record } from "@bay-zero/contracts";
import { connect, table } from "@bay-zero/sdk";
import type { router } from "./index";
import type { storage } from "./storage";
import type { Installation } from "./registry";
const name = "core.frontends";
const approvals = table<{ id: string; digest: string }>(name);
const audit = table<{ id: string; data: string }>("audit.records");
export async function frontends(
  root: string,
  r: ReturnType<typeof router>,
  db: ReturnType<typeof storage>,
  registry: {
    installations: () => Promise<Installation[]>;
    installation: (id: string) => Promise<Installation | undefined>;
  },
  limits = { bytes: 1048576, concurrent: 16, startMs: 3000 },
) {
  await db.migrate({
    name,
    version: 1,
    scope: "instance",
    columns: { id: { type: "text" }, digest: { type: "text" } },
  });
  const p = {
    connection: crypto.randomUUID(),
    actor: "workspace",
    delegation: "",
    shared: new Set<string>(),
    grants: new Set([
      name + ":select",
      name + ":insert",
      name + ":delete",
      "audit.records:insert",
    ]),
  };
  async function approved(id: string, h?: string) {
    return (await db.query(p, approvals.select(approvals.eq("id", id)), h))[0]
      ?.digest;
  }
  async function asset(item: Installation) {
    const { id, manifest, revision } = item;
    if (
      !/^[a-f0-9-]{36}$/.test(id) ||
      manifest.kind !== "app" ||
      !manifest.frontend
    )
      throw Error("denied");
    const path = resolve(root, "deployments", "apps", id, manifest.frontend);
    const info = await stat(path);
    if (
      !info.isFile() ||
      (await canonical(path)) !== path ||
      info.size > limits.bytes
    )
      throw Error("invalid asset");
    const html = await readFile(path);
    if (html.length > limits.bytes) throw Error("asset too large");
    const methods = manifest.frontendMethods ?? [];
    const digest = createHash("sha256")
      .update(JSON.stringify([id, revision, methods]))
      .update(html)
      .digest("hex");
    return { id, digest, methods, html };
  }
  async function review(
    op: string,
    body: Record<string, unknown>,
    actor: { role: string; id: string },
  ) {
    if (actor.role !== "Admin" || typeof body.id !== "string")
      throw Error("denied");
    const id = body.id;
    const item = await registry.installation(id);
    if (!item) throw Error("unknown installation");
    if (op === "review") {
      const { digest, methods } = await asset(item);
      return { digest, methods, approved: (await approved(id)) === digest };
    }
    if (op !== "approve" && op !== "revoke") throw Error("bad request");
    const digest = op === "approve" ? (await asset(item)).digest : null;
    if (digest && body.digest !== digest) throw Error("changed frontend");
    const h = await db.begin(p);
    try {
      await db.query(p, approvals.delete(approvals.eq("id", id)), h);
      if (digest) await db.query(p, approvals.insert({ id, digest }), h);
      await db.query(
        p,
        audit.insert({
          id: crypto.randomUUID(),
          data: JSON.stringify({
            action: "frontend." + op,
            source: "core",
            actor: actor.id,
            target: id,
            timestamp: Date.now(),
            outcome: "success",
            version: 1,
            correlation: crypto.randomUUID(),
            digest,
          }),
        }),
        h,
      );
    } catch (e) {
      await db.finish(p, h, false).catch(() => {});
      throw e;
    }
    await db.finish(p, h, true);
    for (const [ctrl, call] of inflight)
      if (call.id === id && call.digest !== digest) ctrl.abort();
    return {};
  }
  async function active(id: string, digest: string) {
    const item = await registry.installation(id);
    if (!item?.active || !digest || (await approved(id)) !== digest)
      throw Error("denied");
    const file = await asset(item);
    if (file.digest !== digest) throw Error("changed frontend");
    return { item, file };
  }
  const inflight = new Map<AbortController, { id: string; digest: string }>();
  return {
    review,
    async list() {
      const result = [];
      for (const item of await registry.installations())
        if (
          item.active &&
          item.manifest.kind === "app" &&
          item.manifest.frontend
        ) {
          const digest = await approved(item.id);
          if (digest)
            result.push({
              id: item.id,
              name: item.manifest.id,
              digest,
              methods: item.manifest.frontendMethods ?? [],
            });
        }
      return result;
    },
    async frame(id: string, digest: string) {
      const { file } = await active(id, digest);
      return new Response(file.html, {
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
          "Referrer-Policy": "no-referrer",
          "Content-Security-Policy":
            "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'self'",
          "X-Content-Type-Options": "nosniff",
        },
      });
    },
    async call(v: Record<string, unknown>, user: string, signal: AbortSignal) {
      if (
        inflight.size >= limits.concurrent ||
        typeof v.id !== "string" ||
        typeof v.digest !== "string" ||
        typeof v.method !== "string" ||
        !record(v.input)
      )
        throw Error("bad request");
      const ctrl = new AbortController();
      inflight.set(ctrl, { id: v.id, digest: v.digest });
      signal = AbortSignal.any([signal, ctrl.signal]);
      try {
        const { item, file } = await active(v.id, v.digest);
        if (!file.methods.includes(v.method) || !r.ready(item.id, v.method))
          throw Error("denied");
        const key = r.issue({
          name: item.id,
          user,
          kind: "app",
          dispatch: { target: item.id, origin: item.id },
          external: true,
          provides: new Set(),
          grants: new Set([v.method, ...item.grants]),
        });
        const client = connect(r.url, key);
        try {
          const until = performance.now() + limits.startMs;
          while (!client.ready) {
            signal.throwIfAborted();
            if (performance.now() > until) throw Error("unavailable");
            await Bun.sleep(5);
          }
          if ((await approved(item.id)) !== v.digest) throw Error("denied");
          signal.throwIfAborted();
          return await client.call(v.method, v.input, { signal });
        } finally {
          client.close();
          r.revoke(key);
        }
      } finally {
        inflight.delete(ctrl);
      }
    },
  };
}
