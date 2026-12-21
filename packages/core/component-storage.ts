import type { router } from "./index";
import { exposeStorage, type storage } from "./storage";
import type { Schema } from "@bay-zero/contracts";

// Only the trusted host adapter supplies installation and principal identities.
// An unscoped component has no private user or shared-resource authority.
export function componentStorage(
  r: ReturnType<typeof router>,
  db: ReturnType<typeof storage>,
) {
  const permissions = new Map<string, Set<string>>();
  r.embed("bay.storage.v1.migrate", async (params, ctx) => {
    const { schema } = params as { schema: Schema };
    const prefix = "i" + ctx.caller.replaceAll("-", "") + ".";
    if (!/^[a-f0-9-]{36}$/.test(ctx.caller) || !schema.name.startsWith(prefix))
      throw Error("denied");
    await db.migrate({ ...schema, installation: ctx.caller });
    const grants = permissions.get(ctx.caller) ?? new Set<string>();
    for (const action of ["select", "update", "insert", "delete"])
      grants.add(schema.name + ":" + action);
    permissions.set(ctx.caller, grants);
    return null;
  });
  exposeStorage(
    r,
    db,
    (caller, ctx) => ({
      actor: ctx.user ?? "",
      delegation: ctx.user ? ctx.root : caller,
      grants: permissions.get(caller) ?? new Set(),
      shared: new Set(),
    }),
    () => console.error("Storage disconnect cleanup failed"),
  );
}
