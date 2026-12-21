import { randomBytes, createCipheriv, createDecipheriv } from "node:crypto";
import { table } from "@bay-zero/sdk";
import type { storage } from "./storage";
type Scalar = string | number | boolean;
type Values = Record<string, Scalar>;
type Field = {
  type: "string" | "number" | "boolean";
  required?: boolean;
  secret?: boolean;
  user?: boolean;
  default?: Scalar;
  when?: { field: string; equals: Scalar };
  choices?: Scalar[];
};
export type Settings = { version: number; fields: Record<string, Field> };
type Envelope = { version: string; nonce: string; body: string; tag: string };
type Saved = Record<string, Scalar | Envelope>;
export interface Keyring {
  current: string;
  keys: Map<string, Buffer>;
}
export function secrets(keyring: Keyring) {
  function key(id: string) {
    const k = keyring.keys.get(id);
    if (k?.length !== 32) throw Error("missing encryption key");
    return k;
  }
  function decrypt(context: string, value: Envelope): Scalar {
    const d = createDecipheriv(
      "aes-256-gcm",
      key(value.version),
      Buffer.from(value.nonce, "base64"),
    );
    d.setAAD(Buffer.from(context));
    d.setAuthTag(Buffer.from(value.tag, "base64"));
    return JSON.parse(
      Buffer.concat([
        d.update(Buffer.from(value.body, "base64")),
        d.final(),
      ]).toString(),
    );
  }
  function encrypt(context: string, value: Scalar): Envelope {
    const nonce = randomBytes(12),
      version = keyring.current;
    const c = createCipheriv("aes-256-gcm", key(version), nonce);
    c.setAAD(Buffer.from(context));
    const body = Buffer.concat([
      c.update(JSON.stringify(value)),
      c.final(),
    ]).toString("base64");
    return {
      version,
      nonce: nonce.toString("base64"),
      body,
      tag: c.getAuthTag().toString("base64"),
    };
  }
  return { encrypt, decrypt };
}
interface Document {
  schema: Settings;
  instance: Saved;
  users: Record<string, Saved>;
  overrides: string[];
}
function validate(field: Field, v: Scalar) {
  if (
    typeof v !== field.type ||
    (typeof v === "number" && !Number.isFinite(v)) ||
    (field.choices && !field.choices.includes(v))
  )
    throw Error("invalid value");
}
export async function configuration(
  db: ReturnType<typeof storage>,
  ring: Keyring,
  bootstrap: { database: "sqlite" | "postgres" },
) {
  const name = "core.settings",
    t = table<{ id: string; data: string }>(name);
  const p = {
    connection: crypto.randomUUID(),
    actor: "configuration",
    delegation: "",
    shared: new Set<string>(),
    grants: new Set(["insert", "update", "select"].map((k) => name + ":" + k)),
  };
  await db.migrate({
    name,
    version: 1,
    scope: "instance",
    columns: { id: { type: "text" }, data: { type: "json" } },
  });
  p.grants.add("audit.records:insert");
  const audit = table<{ id: string; data: string }>("audit.records");
  await db.migrate({
    name: "audit.records",
    version: 1,
    scope: "instance",
    columns: { id: { type: "text" }, data: { type: "json" } },
  });
  const vault = secrets(ring);
  const listeners = new Set<(id: string) => void>();
  async function load(id: string, h?: string): Promise<Document | undefined> {
    const [row] = await db.query(p, t.select(t.eq("id", id)), h);
    if (row) return JSON.parse(String(row.data));
  }
  async function change(
    id: string,
    fn: (old: Document | undefined) => Document,
    actor = "core",
    action = "configuration.write",
    migration?: { previous: string; replacement: string; check: () => void },
  ) {
    const h = await db.begin(p);
    try {
      const old = await load(id, h);
      const prior = JSON.stringify(old);
      const data = JSON.stringify(fn(old));
      if (data !== prior)
        await db.query(
          p,
          audit.insert({
            id: crypto.randomUUID(),
            data: JSON.stringify({
              source: "core",
              version: 1,
              timestamp: Date.now(),
              action,
              ...(migration && {
                attributes: {
                  previous: migration.previous,
                  replacement: migration.replacement,
                },
              }),
              outcome: "success",
              actor,
              target: id,
              correlation: crypto.randomUUID(),
            }),
          }),
          h,
        );
      await db.query(
        p,
        old ? t.update(t.eq("id", id), { data }) : t.insert({ id, data }),
        h,
      );
      migration?.check();
    } catch (e) {
      await db.finish(p, h, false).catch(() => {});
      throw e;
    }
    await db.finish(p, h, true);
    for (const listener of listeners) listener(id);
  }
  function effective(id: string, doc: Document, user?: string) {
    const values: Values = Object.create(null);
    for (const [k, f] of Object.entries(doc.schema.fields)) {
      if (f.default !== undefined) values[k] = f.default;
      for (const [scope, data] of [
        ["", doc.instance],
        [
          user,
          user && Object.hasOwn(doc.users, user) ? doc.users[user] : undefined,
        ],
      ] as const) {
        if (
          !data ||
          !Object.hasOwn(data, k) ||
          (scope && (!f.user || !doc.overrides.includes(k)))
        )
          continue;
        const v = data[k]!;
        if (!!f.secret !== (typeof v === "object"))
          throw Error("secret classification mismatch");
        values[k] =
          typeof v === "object"
            ? vault.decrypt(JSON.stringify([id, scope, k]), v)
            : v;
        validate(f, values[k]!);
      }
    }
    const missing: string[] = [];
    for (const [k, f] of Object.entries(doc.schema.fields)) {
      if (f.when && values[f.when.field] !== f.when.equals) delete values[k];
      else if (f.required && values[k] === undefined) missing.push(k);
    }
    return { values, missing };
  }
  return {
    migrateAuthority(
      authority: string,
      previous: string,
      replacement: string,
      actor: string,
      check: () => void,
    ) {
      return change(
        "verification." + authority,
        (old) => {
          if (
            !old ||
            old.instance.installation !== previous ||
            previous === replacement
          )
            throw Error("stale authority");
          old.instance.installation = replacement;
          return old;
        },
        actor,
        "auth.authority.migrate",
        { previous, replacement, check },
      );
    },
    pinAuthority(authority: string, installation: string, actor: string) {
      return change(
        "verification." + authority,
        (old) => {
          if (old) {
            if (old.instance.installation !== installation)
              throw Error("issuer migration required");
            return old;
          }
          return {
            schema: {
              version: 1,
              fields: { installation: { type: "string", required: true } },
            },
            instance: { installation },
            users: {},
            overrides: [],
          };
        },
        actor,
        "auth.authority.pin",
      );
    },
    async ready(id: string) {
      const doc = await load(id);
      return !doc || effective(id, doc).missing.length === 0;
    },
    bootstrap: Object.freeze({ ...bootstrap }),
    register: (id: string, schema: Settings) =>
      change(id, (old) => {
        if (id.startsWith("verification.")) throw Error("denied");
        if (old && JSON.stringify(old.schema) === JSON.stringify(schema))
          return old;
        if (schema.version !== (old?.schema.version ?? 0) + 1)
          throw Error("invalid version");
        for (const [k, f] of Object.entries(schema.fields)) {
          if (
            !/^[a-zA-Z][a-zA-Z0-9_]*$/.test(k) ||
            !["string", "number", "boolean"].includes(f.type) ||
            (f.secret && f.default !== undefined)
          )
            throw Error("invalid schema");
          if (f.default !== undefined) validate(f, f.default);
          if (f.when) {
            const parent = schema.fields[f.when.field];
            if (!parent || parent.secret || parent.when)
              throw Error("invalid dependency");
            validate(parent, f.when.equals);
          }
        }
        if (old)
          for (const [k, f] of Object.entries(old.schema.fields))
            if (
              !schema.fields[k] ||
              !!schema.fields[k]?.secret !== !!f.secret ||
              schema.fields[k]?.type !== f.type
            )
              throw Error("migration required");
        return old
          ? { ...old, schema }
          : { schema, instance: {}, users: {}, overrides: [] };
      }),
    write: (
      id: string,
      actor: { admin: boolean; user?: string; actor?: string },
      patch: Values,
      overrides?: string[],
    ) =>
      change(
        id,
        (doc) => {
          if (
            id.startsWith("verification.") ||
            !doc ||
            (!actor.admin && !actor.user) ||
            (overrides && (!actor.admin || actor.user))
          )
            throw Error("denied");
          if (overrides) {
            if (overrides.some((k) => !doc.schema.fields[k]?.user))
              throw Error("invalid override");
            doc.overrides = overrides;
          }
          const scope = actor.user ?? "";
          if (scope && !Object.hasOwn(doc.users, scope))
            Object.defineProperty(doc.users, scope, {
              value: {},
              enumerable: true,
            });
          const dest = scope ? doc.users[scope]! : doc.instance;
          for (const [k, v] of Object.entries(patch)) {
            const field = doc.schema.fields[k];
            if (
              !Object.hasOwn(doc.schema.fields, k) ||
              !field ||
              (scope && (!field.user || !doc.overrides.includes(k)))
            )
              throw Error("denied");
            validate(field, v);
            dest[k] = field.secret
              ? vault.encrypt(JSON.stringify([id, scope, k]), v)
              : v;
          }
          const { values } = effective(id, doc, scope);
          if (Object.keys(patch).some((k) => !Object.hasOwn(values, k)))
            throw Error("inactive setting");
          return doc;
        },
        actor.actor ?? actor.user ?? "core",
      ),
    async read(id: string, user?: string, consumer?: Set<string>) {
      const doc = await load(id);
      if (!doc) throw Error("unknown schema");
      const result = effective(id, doc, user);
      for (const [k, f] of Object.entries(doc.schema.fields))
        if (f.secret && !consumer?.has(id + "." + k)) delete result.values[k];
      return result;
    },
    rotate: (id: string) =>
      change(id, (doc) => {
        if (!doc) throw Error("unknown schema");
        for (const [scope, data] of [
          ["", doc.instance] as const,
          ...Object.entries(doc.users),
        ])
          for (const [k, v] of Object.entries(data))
            if (typeof v === "object") {
              const context = JSON.stringify([id, scope, k]);
              const raw = vault.decrypt(context, v);
              const next = vault.encrypt(context, raw);
              if (vault.decrypt(context, next) !== raw)
                throw Error("rotation failure");
              data[k] = next;
            }
        return doc;
      }),
    subscribe(fn: (id: string) => void) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };
}
