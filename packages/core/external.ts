import { methodPattern, record } from "@bay-zero/contracts";
import { table } from "@bay-zero/sdk";
import { credential, verifier, type identity } from "./identity";
import type { router } from "./index";
import type { storage } from "./storage";
type Registration = {
  user: string;
  name: string;
  grants: string[];
  expires: number;
  proof: string;
  actions: string[];
};
const defaults = {
  pairMs: 300000,
  credentialMs: 90 * 86400000,
  maxPairs: 64,
  maxGrants: 64,
};
export async function externalApps(
  r: ReturnType<typeof router>,
  db: ReturnType<typeof storage>,
  auth: Awaited<ReturnType<typeof identity>>,
  options: Partial<typeof defaults> = {},
) {
  const limits = { ...defaults, ...options };
  const name = "core.external";
  const store = table<{ id: string; data: string }>(name);
  const audit = table<{ id: string; data: string }>("audit.records");
  const p = {
    connection: crypto.randomUUID(),
    actor: "external",
    delegation: "",
    shared: new Set<string>(),
    grants: new Set([
      "audit.records:insert",
      ...["insert", "update", "delete", "select"].map((k) => name + ":" + k),
    ]),
  };
  await db.migrate({
    name,
    version: 1,
    scope: "instance",
    columns: { id: { type: "text" }, data: { type: "json" } },
  });
  async function get<T>(id: string, h?: string): Promise<T | undefined> {
    const [row] = await db.query(p, store.select(store.eq("id", id)), h);
    if (row) return JSON.parse(String(row.data));
  }
  async function write(
    id: string,
    actor: string,
    data: unknown,
    action: string,
  ) {
    const h = await db.begin(p);
    try {
      const prior = await get(id, h),
        where = store.eq("id", id);
      const value = JSON.stringify(data);
      await db.query(
        p,
        data === null
          ? store.delete(where)
          : prior
            ? store.update(where, { data: value })
            : store.insert({ id, data: value }),
        h,
      );
      await db.query(
        p,
        audit.insert({
          id: crypto.randomUUID(),
          data: JSON.stringify({
            action,
            actor,
            target: id,
            source: "core",
            version: 1,
            timestamp: Date.now(),
            outcome: "success",
            correlation: crypto.randomUUID(),
          }),
        }),
        h,
      );
    } catch (e) {
      await db.finish(p, h, false).catch(() => {});
      throw e;
    }
    await db.finish(p, h, true);
  }
  const pairs = new Map<string, Omit<Registration, "proof">>();
  let revision = 0;
  function invalidate(user?: string) {
    revision++;
    r.invalidateExternal(user);
  }
  const unsubscribe = auth.onRevoke((user, session) => {
    if (!session) invalidate(user);
  });
  const allowed = (m: string) =>
    typeof m === "string" &&
    methodPattern.test(m) &&
    !/^bay\.(admin|authentication|objects|users|rpc|storage|password|database|configuration|runtime|audit)\./.test(
      m,
    );
  function list(input: unknown): string[] {
    if (
      !Array.isArray(input) ||
      input.length > limits.maxGrants ||
      !input.every(allowed)
    )
      throw Error("denied");
    return input;
  }
  async function permitted(user: string, methods: string[]) {
    const policy = (await get<string[]>("allowlist")) ?? [];
    const individual = (await get<string[]>("user." + user)) ?? [];
    return (
      policy.length > 0 &&
      methods.every(
        (m) => allowed(m) && policy.includes(m) && individual.includes(m),
      ) &&
      (await auth.active(user))
    );
  }
  r.external(async (raw) => {
    const epoch = revision;
    const [id, secret] = raw.split(".");
    if (!id || !secret) return;
    const app = await get<Registration>("app." + id);
    if (
      !app ||
      app.expires <= Date.now() ||
      app.proof !== verifier(raw) ||
      !(await permitted(app.user, app.grants)) ||
      epoch !== revision
    )
      return;
    return {
      name: "external." + id,
      namespace: app.name,
      kind: "app",
      external: true,
      user: app.user,
      expires: app.expires,
      provides: new Set(app.actions),
      grants: new Set(app.grants),
    };
  });
  return {
    async jobGrants(origin: string, user?: string) {
      if (!origin.startsWith("external.") || !user) return;
      const app = await get<Registration>("app." + origin.slice(9));
      if (
        app &&
        app.user === user &&
        app.expires > Date.now() &&
        (await permitted(user, app.grants))
      )
        return app.grants;
    },
    close() {
      unsubscribe();
      invalidate();
      r.external(undefined);
    },
    async handle(path: string, body: Record<string, unknown>, session: string) {
      if (path === "/external/exchange") {
        if (typeof body.code !== "string") throw Error("denied");
        const key = verifier(body.code),
          entry = pairs.get(key);
        pairs.delete(key);
        if (
          !entry ||
          entry.expires <= Date.now() ||
          !(await permitted(entry.user, entry.grants))
        )
          throw Error("denied");
        const id = crypto.randomUUID(),
          token = id + "." + credential();
        await write(
          "app." + id,
          entry.user,
          {
            ...entry,
            proof: verifier(token),
            expires: Date.now() + limits.credentialMs,
          },
          "external.enroll",
        );
        return { id, token };
      }
      const user = await auth.validate(session);
      if (path === "/external/policy") {
        if (
          user.role !== "Admin" ||
          (body.user !== undefined && typeof body.user !== "string")
        )
          throw Error("denied");
        const target = body.user as string | undefined;
        const grants = list(body.grants);
        await write(
          target ? "user." + target : "allowlist",
          user.id,
          grants,
          "external.grants",
        );
        invalidate(target);
        return {};
      }
      if (path === "/external/approve") {
        const grants = list(body.grants),
          actions = list(body.actions ?? []);
        if (
          typeof body.name !== "string" ||
          !/^ext\.[a-z][a-z0-9_]*$/.test(body.name) ||
          actions.some((m) => !m.startsWith(body.name + ".")) ||
          !(await permitted(user.id, grants))
        )
          throw Error("denied");
        for (const [k, v] of pairs)
          if (v.expires <= Date.now()) pairs.delete(k);
        if (pairs.size >= limits.maxPairs) throw Error("capacity");
        const code = credential();
        pairs.set(verifier(code), {
          user: user.id,
          name: body.name,
          actions,
          grants,
          expires: Date.now() + limits.pairMs,
        });
        return { code };
      }
      if (path === "/external/revoke" && typeof body.id === "string") {
        const key = "app." + body.id;
        const app = await get<Registration>(key);
        if (!app || app.user !== user.id) throw Error("denied");
        await write(key, user.id, null, "external.revoke");
        revision++;
        r.disconnect("external." + body.id);
        return {};
      }
      throw Error("bad request");
    },
  };
}
