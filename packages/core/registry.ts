import { satisfies } from "semver";
import type { Manifest } from "@bay-zero/contracts";
import { table } from "@bay-zero/sdk";
import type { storage } from "./storage";
export interface Installation {
  id: string;
  scope: string;
  revision: string;
  manifest: Manifest;
  grants: string[];
  active: boolean;
  budget?: import("./host").Budget;
}
export function startupOrder(
  records: Installation[],
  selected = new Map<string, Installation>(),
) {
  const providers = new Map<string, Installation>(),
    visiting = new Set<string>(),
    ordered = new Set<Installation>();
  for (const item of records)
    if (item.active) {
      for (const capability of item.manifest.capabilities) {
        if (providers.has(capability) && item.manifest.kind === "service")
          throw Error("duplicate service " + capability);
        if (item.manifest.kind === "service") providers.set(capability, item);
      }
    }
  function visit(item: Installation) {
    if (ordered.has(item)) return;
    if (visiting.has(item.id)) throw Error("cycle at " + item.id);
    visiting.add(item.id);
    for (const [name, range] of Object.entries(item.manifest.dependencies)) {
      const required =
        selected.get(JSON.stringify([item.id, name])) ?? providers.get(name);
      if (!required) throw Error("missing " + name);
      if (!satisfies(required.manifest.version, range))
        throw Error("incompatible " + name);
      visit(required);
    }
    visiting.delete(item.id);
    ordered.add(item);
  }
  for (const item of records) if (item.active) visit(item);
  return [...ordered];
}
export async function registry(db: ReturnType<typeof storage>) {
  const name = "core.installations",
    records = table<{ id: string; data: string }>(name);
  const system = {
    connection: crypto.randomUUID(),
    actor: "core",
    delegation: "",
    shared: new Set<string>(),
    grants: new Set(
      ["insert", "select", "update", "delete"].map((k) => name + ":" + k),
    ),
  };
  await db.migrate({
    name,
    version: 1,
    scope: "instance",
    columns: { id: { type: "text" }, data: { type: "json" } },
  });
  return {
    async save(item: Installation) {
      if (item.grants.some((g) => !item.manifest.permissions.includes(g)))
        throw Error("undeclared grant");
      const h = await db.begin(system);
      try {
        const where = records.eq("id", item.id);
        const existing = await db.query(system, records.select(where), h);
        const data = JSON.stringify(item);
        await db.query(
          system,
          existing.length
            ? records.update(where, { data })
            : records.insert({ id: item.id, data }),
          h,
        );
      } catch (e) {
        await db.finish(system, h, false).catch(() => {});
        throw e;
      }
      await db.finish(system, h, true);
    },
    async remove(id: string) {
      await db.query(system, records.delete(records.eq("id", id)));
    },
    async get(id: string): Promise<Installation | undefined> {
      const [row] = await db.query(
        system,
        records.select(records.eq("id", id)),
      );
      return row ? JSON.parse(String(row.data)) : undefined;
    },
    async list(): Promise<Installation[]> {
      // A single statement already has a consistent view. Restart a full page
      // inside a transaction so later pages share the same snapshot.
      const first = await db.query(system, records.select());
      if (first.length < db.pageSize)
        return first.map((row) => JSON.parse(String(row.data)));
      const all: Installation[] = [];
      const h = await db.begin(system);
      try {
        while (true) {
          const chunk = await db.query(
            system,
            { ...records.select(), offset: all.length },
            h,
          );
          if (!chunk.length) return all;
          for (const row of chunk) all.push(JSON.parse(String(row.data)));
        }
      } finally {
        await db.finish(system, h, false);
      }
    },
  };
}
