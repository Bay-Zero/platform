import { verification, changeKey, identityKey, type Methods } from "./links";
import type { LinkChange, LinkedIdentity } from "@bay-zero/contracts";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
  type Client,
  type PasswordApi,
  createVerifier,
  verifyPassword,
} from "@bay-zero/contracts";
import type { storage } from "./storage";
import { table } from "@bay-zero/sdk";

const day = 86400000;
const defaults = {
  emergencyMs: 10 * 60000,
  deviceMs: 90 * day,
  attemptMs: 120000,
  touchMs: 60000,
  idleMs: 7 * day,
  absoluteMs: 30 * day,
  maxAttempts: 256,
  minPassword: 12,
  maxPassword: 1024,
  windowMs: 60000,
  attemptsPerClient: 10,
};
const names = [
  "core.users",
  "auth.links",
  "auth.link_index",
  "password.verifiers",
  "auth.sessions",
  "auth.devices",
  "auth.recovery",
  "core.config",
  "audit.records",
] as const;
type Name = (typeof names)[number];
type Entry = { id: string; data: string };
type Account = {
  id: string;
  name: string;
  role: "Admin" | "User";
  active: boolean;
  generation?: number;
};
interface Device {
  id: string;
  user: string;
  name: string;
  issued: number;
  proof: string;
  session: string;
}
interface Session {
  generation?: number;
  device?: string;
  user: string;
  issued: number;
  last: number;
}
export const credential = () => randomBytes(32).toString("base64url");
export const verifier = (s: string) =>
  createHash("sha256").update(s).digest("hex");
const eq = (a: string, b: string) =>
  a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
export async function identity(
  db: ReturnType<typeof storage>,
  provider: Client<PasswordApi>,
  setupVerifier: string,
  options: Partial<typeof defaults> = {},
  now = Date.now,
  methods: Methods = new Map(),
) {
  const limits = { ...defaults, ...options };
  if (
    !/^[a-f0-9]{64}$/.test(setupVerifier) ||
    !Object.values(limits).every((v) => Number.isSafeInteger(v) && v > 0)
  )
    throw Error("invalid identity settings");
  for (const name of names)
    await db.migrate({
      name,
      version: 1,
      scope: "instance",
      columns: { id: { type: "text" }, data: { type: "json" } },
    });
  const grants = new Set(
    names.flatMap((name) =>
      ["select", "insert", "update", "delete"].map((k) => name + ":" + k),
    ),
  );
  const system = {
    connection: crypto.randomUUID(),
    actor: "identity",
    delegation: "",
    shared: new Set<string>(),
    grants,
  };
  const deviceListeners = new Set<(id: string) => void>();
  const attempts = new Map<string, { client: string; expires: number }>();
  const rates = new Map<string, { count: number; expires: number }>();
  const listeners = new Set<(id: string, session?: string) => void>();
  function access(h?: string) {
    const run = (q: Parameters<typeof db.query>[1]) => db.query(system, q, h);
    function model(name: Name) {
      const t = table<Entry>(name);
      return {
        async get<T>(id: string): Promise<T | undefined> {
          const [row] = await run(t.select(t.eq("id", id)));
          if (row) return JSON.parse(String(row.data));
        },
        add: (id: string, data: unknown) =>
          run(t.insert({ id, data: JSON.stringify(data) })),
        update: (id: string, data: unknown) =>
          run(t.update(t.eq("id", id), { data: JSON.stringify(data) })),
        remove: (id: string) => run(t.delete(t.eq("id", id))),
      };
    }
    return {
      model,
      audit: (
        action: string,
        outcome: "success" | "failure" | "denial",
        actor: string | null,
        target: string | null,
      ) =>
        model("audit.records").add(crypto.randomUUID(), {
          source: "core",
          version: 1,
          timestamp: now(),
          action,
          outcome,
          actor,
          target,
          correlation: crypto.randomUUID(),
        }),
    };
  }
  const direct = access();
  const proofs = verification(methods, limits, now);
  async function linked(account: Account, a: typeof direct) {
    return (
      (await a.model("auth.link_index").get<LinkedIdentity[]>(account.id)) ?? [
        { authority: "password", subject: account.name },
      ]
    );
  }
  async function owns(id: string, link: LinkedIdentity, a: typeof direct) {
    return id === (await a.model("auth.links").get<string>(identityKey(link)));
  }

  async function atomic<T>(fn: (a: ReturnType<typeof access>) => Promise<T>) {
    const h = await db.begin(system);
    let result: T;
    try {
      result = await fn(access(h));
    } catch (e) {
      await db.finish(system, h, false).catch(() => {});
      throw e;
    }
    await db.finish(system, h, true);
    return result;
  }
  async function reject(action: string): Promise<never> {
    await direct.audit(action, "denial", null, null);
    throw Error("denied");
  }
  function check(name: string, password: string) {
    return (
      typeof name === "string" &&
      /^[a-z0-9._-]{1,64}$/.test(name) &&
      typeof password === "string" &&
      password.length >= limits.minPassword &&
      Buffer.byteLength(password) <= limits.maxPassword
    );
  }
  async function current(raw: string, a = direct) {
    const id = verifier(raw),
      session = await a.model("auth.sessions").get<Session>(id);
    if (
      !session ||
      now() - session.last >= limits.idleMs ||
      now() - session.issued >= limits.absoluteMs
    )
      throw Error("denied");
    const user = await a.model("core.users").get<Account>(session.user);
    if (
      !user?.active ||
      (user.generation ?? 0) !== (session.generation ?? 0) ||
      session.issued <
        ((await a.model("core.config").get<number>("revoke." + user.id)) ?? 0)
    )
      throw Error("denied");
    return { user, session, id };
  }
  async function provision(
    name: string,
    password: string,
    adminSession?: string,
    emergency?: string,
  ) {
    if (!check(name, password)) return reject("users.create");
    if (
      adminSession !== undefined &&
      (await current(adminSession)).user.role !== "Admin"
    )
      return reject("users.create");
    const hash = await provider.call(createVerifier, { password });
    return atomic(async (a) => {
      const actor =
        adminSession === undefined
          ? null
          : (await current(adminSession, a)).user;
      if (actor && actor.role !== "Admin") throw Error("denied");
      if (emergency) {
        const record = await a
          .model("core.config")
          .get<{ proof: string; expires: number }>("emergency");
        if (
          !record ||
          record.expires <= now() ||
          !eq(record.proof, verifier(emergency))
        )
          throw Error("denied");
        await a.model("core.config").remove("emergency");
        await a.audit("auth.emergency.complete", "success", null, null);
      } else if (!actor) {
        await a.model("core.config").add("setupComplete", true);
        await a.model("core.config").add("publicRegistration", false);
      }
      const id = crypto.randomUUID();
      const account: Account = {
        id,
        name,
        role: actor ? "User" : "Admin",
        active: true,
      };
      await a.model("core.users").add(id, account);
      await a.model("core.config").add("name." + name, id);
      await a.model("auth.links").add("password:" + name, id);
      await a.model("password.verifiers").add(id, hash);
      await a.audit("users.create", "success", actor?.id ?? null, id);
      return account;
    });
  }
  return {
    // Only host startup can call this method. No management or RPC route issues codes.
    async issueEmergency() {
      const code = credential();
      await atomic(async (a) => {
        const cfg = a.model("core.config");
        if (!(await cfg.get("setupComplete"))) throw Error("denied");
        const record = {
          proof: verifier(code),
          expires: now() + limits.emergencyMs,
        };
        if (await cfg.get("emergency")) await cfg.update("emergency", record);
        else await cfg.add("emergency", record);
        await a.audit("auth.emergency.issue", "success", null, null);
      });
      return code;
    },
    async emergency(token: string, name: string, password: string) {
      const record = await direct
        .model("core.config")
        .get<{ proof: string; expires: number }>("emergency");
      if (
        !record ||
        record.expires <= now() ||
        !eq(record.proof, verifier(token))
      )
        return reject("auth.emergency.complete");
      return provision(name, password, undefined, token);
    },
    async links(raw: string) {
      const { user } = await current(raw);
      return linked(user, direct);
    },
    async beginChange(raw: string, change: LinkChange) {
      const { user, id } = await current(raw);
      const operation = changeKey(change);
      if (!(await owns(user.id, change.current, direct)))
        return reject("auth.reauthenticate");
      if (
        change.target.authority === "password" &&
        change.target.subject !== user.name
      )
        return reject("auth.change");
      return proofs.begin(
        id,
        operation,
        change.current.authority,
        change.operation === "link" ? change.target.authority : undefined,
      );
    },
    async completeChange(
      raw: string,
      change: LinkChange,
      attempt: string,
      proof: string,
      newProof?: string,
    ) {
      const action = change?.operation === "link" ? "auth.link" : "auth.unlink";
      try {
        const entry = proofs.take(attempt, verifier(raw), changeKey(change));
        const { user } = await current(raw);
        const oldKey = identityKey(change.current),
          key = identityKey(change.target);
        let verifiedHash: string | undefined;
        if (change.current.authority === "password") {
          const hash = await direct
            .model("password.verifiers")
            .get<string>(user.id);
          verifiedHash = hash;
          if (
            !hash ||
            !check(user.name, proof) ||
            !(await provider.call(verifyPassword, {
              password: proof,
              verifier: hash,
            }))
          )
            throw Error("denied");
        } else if (identityKey(await entry.current.complete(proof)) !== oldKey)
          throw Error("denied");
        let hash: string | undefined;
        if (change.operation === "link") {
          if (!newProof || !entry.target) throw Error("denied");
          if (change.target.authority === "password") {
            if (!check(user.name, newProof)) throw Error("denied");
            hash = await provider.call(createVerifier, { password: newProof });
          } else if (identityKey(await entry.target.complete(newProof)) !== key)
            throw Error("denied");
        }
        await atomic(async (a) => {
          const { user: account } = await current(raw, a);
          if (
            verifiedHash &&
            verifiedHash !==
              (await a.model("password.verifiers").get(account.id))
          )
            throw Error("denied");
          if (!(await owns(account.id, change.current, a)))
            throw Error("denied");
          const links = await linked(account, a);
          const existing = await a.model("auth.links").get<string>(key);
          if (change.operation === "link") {
            if (existing) throw Error("denied");
            await a.model("auth.links").add(key, account.id);
            if (hash) await a.model("password.verifiers").add(account.id, hash);
            links.push({
              authority: change.target.authority,
              subject: change.target.subject,
            });
          } else {
            const index = links.findIndex((i) => identityKey(i) === key);
            if (existing !== account.id || index < 0) throw Error("denied");
            links.splice(index, 1);
            if (
              !links.some(
                (i) =>
                  i.authority === "password" ||
                  (methods.has(i.authority) &&
                    methods.get(i.authority)?.available?.() !== false),
              )
            )
              throw Error("denied");
            await a.model("auth.links").remove(key);
            if (change.target.authority === "password") {
              if (!(await a.model("core.config").get("name." + account.name)))
                await a
                  .model("core.config")
                  .add("name." + account.name, account.id);
              await a.model("password.verifiers").remove(account.id);
              await a.model("auth.recovery").remove(account.id);
            }
          }
          if (entry.expires <= now()) throw Error("denied");
          const index = a.model("auth.link_index");
          if (await index.get(account.id))
            await index.update(account.id, links);
          else await index.add(account.id, links);
          await a.audit(action, "success", account.id, account.id);
        });
      } catch (e) {
        if (e instanceof Error && e.message === "denied") return reject(action);
        throw e;
      }
    },
    async beginVerified(client: string, authority: string) {
      if (!client || !methods.has(authority)) return reject("auth.login");
      return proofs.begin(verifier(client), "login", authority);
    },
    async completeVerified(client: string, attempt: string, proof: string) {
      try {
        const entry = proofs.take(attempt, verifier(client), "login");
        const key = identityKey(await entry.current.complete(proof));
        const raw = credential();
        await atomic(async (a) => {
          const id = await a.model("auth.links").get<string>(key);
          const user = id && (await a.model("core.users").get<Account>(id));
          if (!user || !user.active || entry.expires <= now())
            throw Error("denied");
          await a.model("auth.sessions").add(verifier(raw), {
            user: user.id,
            generation: user.generation ?? 0,
            issued: now(),
            last: now(),
          });
          await a.audit("auth.login", "success", user.id, user.id);
        });
        return raw;
      } catch (e) {
        if (e instanceof Error && e.message === "denied")
          return reject("auth.login");
        throw e;
      }
    },
    active: async (id: string) =>
      Boolean((await direct.model("core.users").get<Account>(id))?.active),
    initialized: async () =>
      Boolean(await direct.model("core.config").get("setupComplete")),
    async setup(token: string, name: string, password: string) {
      if (
        !eq(verifier(token), setupVerifier) ||
        (await direct.model("core.config").get("setupComplete"))
      )
        return reject("auth.setup");
      return provision(name, password);
    },
    create: (raw: string, name: string, password: string) =>
      provision(name, password, raw),
    async begin(client: string) {
      const time = now();
      for (const map of [attempts, rates])
        for (const [id, v] of map) if (v.expires <= time) map.delete(id);
      const key = verifier(client);
      const bucket = rates.get(key) ?? {
        count: 0,
        expires: time + limits.windowMs,
      };
      if (
        !client ||
        attempts.size >= limits.maxAttempts ||
        (!rates.has(key) && rates.size >= limits.maxAttempts) ||
        bucket.count >= limits.attemptsPerClient
      )
        return reject("auth.begin");
      bucket.count++;
      rates.set(key, bucket);
      const id = credential();
      attempts.set(verifier(id), {
        client: key,
        expires: time + limits.attemptMs,
      });
      return id;
    },
    async complete(
      client: string,
      attempt: string,
      name: string,
      password: string,
    ) {
      const key = verifier(attempt),
        record = attempts.get(key);
      attempts.delete(key);
      if (
        !record ||
        record.expires <= now() ||
        record.client !== verifier(client) ||
        !check(name, password)
      )
        return reject("auth.login");
      const user = await direct
        .model("auth.links")
        .get<string>("password:" + name);
      const hash =
        user && (await direct.model("password.verifiers").get<string>(user));
      if (
        !user ||
        !hash ||
        !(await provider.call(verifyPassword, { password, verifier: hash }))
      )
        return reject("auth.login");
      const raw = credential();
      const ok = await atomic(async (a) => {
        const account = await a.model("core.users").get<Account>(user);
        if (
          !account?.active ||
          record.expires <= now() ||
          hash !== (await a.model("password.verifiers").get(user))
        ) {
          await a.audit("auth.login", "denial", null, user);
          return false;
        }
        await a.model("auth.sessions").add(verifier(raw), {
          user,
          generation: account.generation ?? 0,
          issued: now(),
          last: now(),
        });
        await a.audit("auth.login", "success", user, user);
        return true;
      });
      if (!ok) throw Error("denied");
      return raw;
    },
    async validate(raw: string) {
      const { user, id, session } = await current(raw);
      if (now() - session.last >= Math.min(limits.idleMs / 2, limits.touchMs))
        await direct
          .model("auth.sessions")
          .update(id, { ...session, last: now() });
      return user;
    },
    onDeviceRevoked(fn: (id: string) => void) {
      deviceListeners.add(fn);
      return () => deviceListeners.delete(fn);
    },
    async issueRecovery(raw: string, password: string) {
      const { user } = await current(raw);
      const hash = await direct
        .model("password.verifiers")
        .get<string>(user.id);
      if (
        !hash ||
        !check(user.name, password) ||
        !(await provider.call(verifyPassword, { password, verifier: hash }))
      )
        return reject("auth.recovery.issue");
      const code = credential();
      await atomic(async (a) => {
        await current(raw, a);
        if (hash !== (await a.model("password.verifiers").get(user.id)))
          throw Error("denied");
        const records = a.model("auth.recovery");
        if (await records.get(user.id))
          await records.update(user.id, verifier(code));
        else await records.add(user.id, verifier(code));
        await a.audit("auth.recovery.issue", "success", user.id, user.id);
      });
      return code;
    },
    async recover(name: string, code: string, password: string) {
      if (!check(name, password)) return reject("auth.recover");
      const id = await direct
        .model("auth.links")
        .get<string>("password:" + name);
      const proof = id && (await direct.model("auth.recovery").get<string>(id));
      if (!id || !proof || !eq(proof, verifier(code)))
        return reject("auth.recover");
      const hash = await provider.call(createVerifier, { password });
      await atomic(async (a) => {
        const user = await a.model("core.users").get<Account>(id);
        if (!user?.active || proof !== (await a.model("auth.recovery").get(id)))
          throw Error("denied");
        await a.model("auth.recovery").remove(id);
        await a.model("password.verifiers").update(id, hash);
        await a
          .model("core.users")
          .update(id, { ...user, generation: (user.generation ?? 0) + 1 });
        await a.audit("auth.recover", "success", id, id);
      });
      for (const fn of listeners) fn(id);
    },
    async registerDevice(raw: string, name: string) {
      if (!name.trim() || name.length > 128) throw Error("bad request");
      const token = credential(),
        id = crypto.randomUUID();
      await atomic(async (a) => {
        const { user, session, id: sessionId } = await current(raw, a);
        if (session.device) throw Error("denied");
        const device: Device = {
          id,
          name,
          user: user.id,
          issued: now(),
          proof: verifier(token),
          session: sessionId,
        };
        await a.model("auth.devices").add(id, device);
        await a
          .model("auth.sessions")
          .update(sessionId, { ...session, device: id });
        await a.audit("device.register", "success", user.id, id);
      });
      return { id, token };
    },
    async currentDevice(raw: string) {
      const { session, user } = await current(raw);
      if (!session.device) throw Error("device required");
      const d = await direct.model("auth.devices").get<Device>(session.device);
      if (
        !d ||
        d.user !== user.id ||
        d.session !== verifier(raw) ||
        now() - d.issued >= limits.deviceMs
      )
        throw Error("device unavailable");
      return { id: d.id, user: user.id };
    },
    async validDevice(user: string, id: string) {
      const d = await direct.model("auth.devices").get<Device>(id);
      return !!d && d.user === user && now() - d.issued < limits.deviceMs;
    },
    async devices(raw: string) {
      const { user } = await current(raw);
      const list = table<Entry>("auth.devices"),
        result = [];
      const q = list.select();
      let offset = 0;
      while (true) {
        const rows = await db.query(system, { ...q, offset });
        if (!rows.length) return result;
        for (const row of rows) {
          const d: Device = JSON.parse(String(row.data));
          if (d.user === user.id)
            result.push({ id: d.id, name: d.name, issued: d.issued });
        }
        offset += rows.length;
      }
    },
    async renewDevice(raw: string, id: string, prior: string) {
      const token = credential();
      await atomic(async (a) => {
        const { user } = await current(raw, a);
        const d = await a.model("auth.devices").get<Device>(id);
        if (
          !d ||
          d.user !== user.id ||
          now() - d.issued >= limits.deviceMs ||
          !eq(d.proof, verifier(prior))
        )
          throw Error("denied");
        await a
          .model("auth.devices")
          .update(id, { ...d, issued: now(), proof: verifier(token) });
        await a.audit("device.renew", "success", user.id, id);
      });
      return { token };
    },
    async revokeDevice(raw: string, id: string) {
      const device = await atomic(async (a) => {
        const { user } = await current(raw, a);
        const d = await a.model("auth.devices").get<Device>(id);
        if (!d || d.user !== user.id) throw Error("denied");
        await a.model("auth.devices").remove(id);
        await a.model("auth.sessions").remove(d.session);
        await a.audit("device.revoke", "success", user.id, id);
        return d;
      });
      for (const listener of listeners) listener(device.user, device.session);
      for (const fn of deviceListeners) fn(id);
    },
    async revoke(raw: string) {
      const user = await atomic(async (a) => {
        const { id, user } = await current(raw, a);
        await a.model("auth.sessions").remove(id);
        await a.audit("auth.revoke", "success", user.id, id);
        return user;
      });
      for (const fn of listeners) fn(user.id, verifier(raw));
    },
    async disable(raw: string, id: string) {
      await atomic(async (a) => {
        const { user } = await current(raw, a);
        if (user.role !== "Admin" || id === user.id) throw Error("denied");
        const account = await a.model("core.users").get<Account>(id);
        if (!account) throw Error("unknown account");
        await a.model("core.users").update(id, { ...account, active: false });
        await a.model("core.config").add("revoke." + id, now() + 1);
        await a.audit("users.disable", "success", user.id, id);
      });
      for (const fn of listeners) fn(id);
    },
    onRevoke(listener: (user: string, session?: string) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
