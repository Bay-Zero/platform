import { fileSettings } from "./file-settings";
import { verificationRegistry } from "./verification";
import { configRead } from "@bay-zero/contracts";
import { statfs } from "node:fs/promises";
import { join } from "node:path";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { randomBytes } from "node:crypto";
import type { router } from "./index";
import { record } from "@bay-zero/contracts";
import { configuration, type Settings } from "./configuration";
import { providerSettings } from "./providers";
import { registry } from "./registry";
import { hostBudget, validateBudget, type Budget } from "./host";
import { staging } from "./staging";
import { manager } from "./runtime";
import type { storage } from "./storage";
import { table } from "@bay-zero/sdk";

export function hostKeys(root: string) {
  const path = join(root, "configuration.keys");
  if (!existsSync(path))
    writeFileSync(
      path,
      JSON.stringify({
        current: "1",
        keys: { "1": randomBytes(32).toString("base64") },
      }),
      { flag: "wx", mode: 0o600 },
    );
  const { current, keys } = JSON.parse(readFileSync(path, "utf8")) as {
    current: string;
    keys: Record<string, string>;
  };
  const ring = new Map(
    Object.entries(keys).map(([v, k]) => [v, Buffer.from(k, "base64")]),
  );
  if (!ring.has(current) || [...ring.values()].some((k) => k.length !== 32))
    throw Error("invalid keyring");
  return { current, keys: ring };
}
export async function administration(
  root: string,
  r: ReturnType<typeof router>,
  db: ReturnType<typeof storage>,
  verificationOptions?: Parameters<typeof verificationRegistry>[2],
  database: "sqlite" | "postgres" = "sqlite",
  deploymentRoot = root,
) {
  const records = await registry(db);
  const settings = await configuration(db, hostKeys(root), {
    database,
  });
  const objects = await fileSettings(settings, root);
  const unsubscribe = settings.subscribe(r.configurationChanged);
  const detach = r.embed(configRead, async (_, ctx) => {
    const secrets = new Set(
      [...ctx.grants]
        .filter((g) => g.startsWith("secret."))
        .map((g) => ctx.caller + "." + g.slice(7)),
    );
    return settings.read(ctx.caller, ctx.user, secrets);
  });
  const selection = providerSettings(settings, records);
  const verification = verificationRegistry(r, settings, verificationOptions);
  const resolve: typeof selection.resolve = async (caller, method, user) =>
    method.startsWith("verify.")
      ? verification.resolve(caller, method)
      : selection.resolve(caller, method, user);
  const budget = hostBudget();
  const stages = staging(deploymentRoot, undefined, budget);
  const runtimes = manager(
    deploymentRoot,
    r,
    records,
    async (item) => settings.ready(item.id),
    {},
    budget,
    resolve,
  );
  const items = await records.list();
  await verification.restore(items);
  r.configureProviders(
    resolve,
    items
      .filter((i) => i.manifest.kind === "provider")
      .flatMap((i) => i.manifest.capabilities),
  );
  const audit = table<{ id: string; data: string }>("audit.records");
  const pending = table<{ id: string; data: string }>("audit.pending");
  await db.migrate({
    name: "audit.pending",
    scope: "instance",
    version: 1,
    columns: { id: { type: "text" }, data: { type: "json" } },
  });
  const principal = {
    connection: crypto.randomUUID(),
    actor: "administration",
    delegation: "",
    shared: new Set<string>(),
    grants: new Set([
      "audit.records:insert",
      "audit.pending:insert",
      "audit.pending:delete",
      "audit.pending:select",
    ]),
  };
  async function logEffect(
    effect: {
      action: string;
      actor: string;
      target: string;
      correlation: string;
    },
    outcome: string,
  ) {
    const h = await db.begin(principal),
      id = effect.correlation;
    try {
      await db.query(
        principal,
        audit.insert({
          id: crypto.randomUUID(),
          data: JSON.stringify({
            ...effect,
            source: "core",
            version: 1,
            timestamp: Date.now(),
            outcome,
          }),
        }),
        h,
      );
      await db.query(
        principal,
        outcome === "intent"
          ? pending.insert({ id, data: JSON.stringify(effect) })
          : pending.delete(pending.eq("id", id)),
        h,
      );
    } catch (e) {
      await db.finish(principal, h, false).catch(() => {});
      throw e;
    }
    await db.finish(principal, h, true);
  }
  // An interrupted process cannot prove the external operation succeeded.
  for (;;) {
    const unfinished = await db.query(principal, pending.select());
    if (!unfinished.length) break;
    for (const row of unfinished)
      await logEffect(JSON.parse(String(row.data)), "unknown");
  }
  async function handle(
    path: string,
    body: Record<string, unknown>,
    actor: { role: string; id: string },
  ) {
    const field = (k: string) => {
      const v = body[k];
      if (typeof v !== "string" || !v) throw Error("bad request");
      return v;
    };
    if (path === "/providers/override" || path === "/admin/providers") {
      const personal = path === "/providers/override";
      if (!personal && actor.role !== "Admin") throw Error("denied");
      if (
        body.allowOverride !== undefined &&
        typeof body.allowOverride !== "boolean"
      )
        throw Error("bad request");
      await selection.select(
        personal
          ? { admin: false, user: actor.id }
          : { admin: true, actor: actor.id },
        {
          service: field("service"),
          method: field("method"),
          provider: field("provider"),
        },
        body.allowOverride,
      );
      return {};
    }
    if (actor.role !== "Admin") throw Error("denied");
    if (path === "/admin/headroom") {
      const fs = await statfs(root);
      return { availableBytes: fs.bavail * fs.bsize };
    }
    if (path === "/admin/components")
      return (await records.list()).map((i) => ({
        ...i,
        state: runtimes.status(i.id),
        ready: i.manifest.capabilities.filter((m) => r.ready(i.id, m)),
      }));
    if (path === "/admin/stage")
      return stages.prepare(
        body.directory !== undefined
          ? { directory: field("directory") }
          : { git: field("git"), revision: field("revision") },
      );
    const id = field("id");
    if (path === "/admin/verification/migrate") {
      const all = await records.list();
      const previous = field("previous");
      const item = all.find((i) => i.id === id);
      if (
        !item ||
        !all.some(
          (i) =>
            i.active && i.id === previous && i.manifest.kind === "provider",
        )
      )
        throw Error("denied");
      await verification.migrate(field("authority"), previous, item, actor.id);
      return {};
    }
    if (path === "/admin/verification") {
      const item = await records.get(id);
      if (!item) throw Error("denied");
      await verification.select(field("authority"), item, actor.id);
      return {};
    }
    if (path === "/admin/settings" || path === "/admin/schema") {
      if (!(await records.get(id))) throw Error("denied");
      if (path === "/admin/schema") {
        if (!record(body.schema) || !record(body.schema.fields))
          throw Error("bad request");
        await settings.register(id, body.schema as unknown as Settings);
      } else if (body.patch !== undefined) {
        if (
          !record(body.patch) ||
          !Object.values(body.patch).every((v) =>
            ["string", "boolean", "number"].includes(typeof v),
          )
        )
          throw Error("bad request");
        await settings.write(
          id,
          { admin: true, actor: actor.id },
          body.patch as Record<string, string | number | boolean>,
        );
      }
      return settings.read(id);
    }
    if (path === "/admin/usage") return { structuredBytes: await db.usage(id) };
    if (
      ![
        "/admin/quotas",
        "/admin/resources",
        "/admin/install",
        "/admin/activate",
        "/admin/deactivate",
        "/admin/restart",
        "/admin/uninstall",
      ].includes(path)
    )
      throw Error("bad request");
    const correlation = crypto.randomUUID();
    const log = (outcome: string) =>
      logEffect(
        { action: path, actor: actor.id, target: id, correlation },
        outcome,
      );
    await log("intent");
    try {
      if (path === "/admin/resources") {
        const item = await records.get(id);
        if (
          !item ||
          item.active ||
          !record(body.budget) ||
          Object.keys(body.budget).some(
            (k) =>
              ![
                "tasks",
                "cpu",
                "memory",
                "descriptors",
                "swap",
                "ioWeight",
              ].includes(k),
          )
        )
          throw Error("bad request");
        const budget = body.budget as Budget;
        validateBudget(budget);
        await records.save({ ...item, budget });
      } else if (path === "/admin/quotas") {
        if (
          typeof body.total !== "number" ||
          typeof body.perUser !== "number" ||
          !(await records.get(id))
        )
          throw Error("bad request");
        await db.setQuota(id, body.total, body.perUser);
      } else if (path === "/admin/install") {
        if (
          !Array.isArray(body.grants) ||
          !body.grants.every((g) => typeof g === "string")
        )
          throw Error("bad request");
        const entry = await stages.approve(id, field("revision"), body.grants);
        if (entry.manifest.kind === "provider")
          r.configureProviders(resolve, entry.manifest.capabilities);
        await records.save({
          id,
          scope: "instance",
          revision: entry.revision,
          manifest: entry.manifest,
          grants: entry.grants,
          active: false,
        });
      } else if (path === "/admin/activate") await runtimes.activate(id);
      else if (path === "/admin/deactivate") await runtimes.deactivate(id);
      else if (path === "/admin/restart") await runtimes.restart(id);
      else await runtimes.uninstall(id);
    } catch (e) {
      await log("failure");
      throw e;
    }
    await log("success");
    return {};
  }
  return {
    handle,
    objects,
    installations: records.list,
    installation: records.get,
    resolve,
    methods: verification.methods,
    close: async () => {
      verification.close();
      unsubscribe();
      detach();
      await runtimes.close();
    },
    reconcile: runtimes.reconcile,
  };
}
