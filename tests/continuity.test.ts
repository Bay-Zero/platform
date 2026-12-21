import { verification } from "../packages/core/links";
import { test, expect } from "bun:test";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, rmSync } from "node:fs";
import { bootstrap, router, administration, registry } from "@bay-zero/core";
import {
  verificationMethods,
  continuityMethod,
  type Params,
} from "@bay-zero/contracts";
import { connect, table } from "@bay-zero/sdk";

test("issuer migration requires a live pinned attestation and atomic audit", async () => {
  const root = mkdtempSync(join(tmpdir(), "bay-continuity-"));
  const r = router(),
    { db, close } = await bootstrap(r, join(root, "db"));
  const reg = await registry(db);
  const methods = verificationMethods("demo"),
    attest = continuityMethod("demo");
  const capabilities = [...Object.values(methods), attest];
  const previous = crypto.randomUUID(),
    id = crypto.randomUUID();
  const actor = { role: "Admin", id: "admin" };
  const clients: { close(): void }[] = [];
  let rejectAudit = false;
  const fault = {
    ...db,
    query: async (...args: Parameters<typeof db.query>) => {
      if (rejectAudit && args[1].table === "audit.records")
        throw Error("audit unavailable");
      return db.query(...args);
    },
  };
  let admin: Awaited<ReturnType<typeof administration>> | undefined;
  try {
    for (const installation of [previous, id])
      await reg.save({
        id: installation,
        scope: "instance",
        revision: "abc",
        active: true,
        grants: [],
        manifest: {
          schema: 1,
          id: "demo",
          kind: "provider",
          version: "1.0.0",
          permissions: [],
          capabilities,
          dependencies: {},
          start: ["bun", "run.ts"],
        },
      });
    let now = Date.now();
    admin = await administration(root, r, fault, { now: () => now });
    const migrate = (who = actor) =>
      admin!.handle(
        "/admin/verification/migrate",
        { authority: "demo", previous, id },
        who,
      );
    await admin.handle(
      "/admin/verification",
      { authority: "demo", id: previous },
      actor,
    );
    let answer: (input: Params) => Promise<unknown> = async () => null;
    let replacementCalls = 0;
    async function start(name: string) {
      const client = connect(
        r.url,
        r.issue({
          name,
          kind: "provider",
          provides: new Set(capabilities),
          grants: new Set(),
        }),
        {
          [methods.begin]: async () => name,
          [methods.complete]: async () => null,
          [attest]: async (input) => {
            if (name !== previous) replacementCalls++;
            return answer(input);
          },
        },
      );
      clients.push(client);
      while (!client.ready) await Bun.sleep(5);
    }
    await start(id);
    await expect(migrate()).rejects.toThrow("unavailable");
    await start(previous);
    await expect(migrate({ role: "User", id: "admin" })).rejects.toThrow(
      "denied",
    );
    answer = async (input) => {
      now += 30001;
      return { ...input, continuous: true };
    };
    await expect(migrate()).rejects.toThrow("expired challenge");
    let replay: unknown;
    answer = async (input) => {
      replay = { ...input, continuous: true };
      return { ...input, continuous: true, replacement: previous };
    };
    await expect(migrate()).rejects.toThrow("denied");
    answer = async () => replay;
    await expect(migrate()).rejects.toThrow("denied");
    answer = async (input) => {
      r.disconnect(previous);
      return { ...input, continuous: true };
    };
    await expect(migrate()).rejects.toThrow();
    while (!r.ready(previous, attest)) await Bun.sleep(5);
    answer = async (input) => ({ ...input, continuous: true });
    rejectAudit = true;
    await expect(migrate()).rejects.toThrow("audit unavailable");
    const current = () =>
      admin!.methods.get("demo")!.begin({ nonce: "test", purpose: "login" });
    expect(await current()).toBe(previous);
    rejectAudit = false;
    const proofs = verification(
      admin.methods,
      { attemptMs: 60000, maxAttempts: 4 },
      Date.now,
    );
    const stale = await proofs.begin("client", "login", "demo");
    await migrate();
    await expect(
      proofs.take(stale.attempt, "client", "login").current.complete("old"),
    ).rejects.toThrow("denied");
    expect(await current()).toBe(id);
    expect(replacementCalls).toBe(0);
    await expect(migrate()).rejects.toThrow("denied");
    await admin.close();
    admin = await administration(root, r, db);
    while (!r.registered("core.authentication")) await Bun.sleep(5);
    expect(await current()).toBe(id);
    const rows = await db.query(
      {
        actor: "test",
        connection: "test",
        delegation: "",
        shared: new Set(),
        grants: new Set(["audit.records:select"]),
      },
      table<{ id: string; data: string }>("audit.records").select(),
    );
    const audit = rows
      .map((row) => JSON.parse(String(row.data)))
      .filter((row) => row.action === "auth.authority.migrate");
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      actor: "admin",
      attributes: { previous, replacement: id },
    });
    expect(JSON.stringify(audit)).not.toContain("nonce");
  } finally {
    for (const client of clients) client.close();
    await admin?.close();
    await close();
    await r.stop();
    rmSync(root, { recursive: true });
  }
});
