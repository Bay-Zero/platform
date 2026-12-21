import { temporaryS3 } from "./s3-fixture";
import { temporaryPostgres } from "./postgres-fixture";
import { fileSettings } from "../packages/core/file-settings";
import { configuration, hostKeys } from "@bay-zero/core";
import { test, expect } from "bun:test";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, rmSync, mkdirSync } from "node:fs";
import { router, bootstrap, fileStorage, objectProvider } from "@bay-zero/core";
import { connect, transfer } from "@bay-zero/sdk";
import type { Transfer, FilesApi, ObjectCommand } from "@bay-zero/contracts";
async function fixture(s3 = false, uri?: string) {
  const dir = mkdtempSync(join(tmpdir(), "bay-file-")),
    r = router();
  const db = await bootstrap(r, uri ?? join(dir, "db"));
  const cleanup = [
    async () => {
      await r.stop();
      rmSync(dir, { recursive: true, force: true });
    },
    db.close,
  ];
  try {
    await db.db.migrate({
      name: "audit.records",
      version: 1,
      scope: "instance",
      columns: { id: { type: "text" }, data: { type: "json" } },
    });
    const settings = await configuration(db.db, hostKeys(dir), {
      database: uri ? "postgres" : "sqlite",
    });
    const selection = await fileSettings(settings, dir);
    const remote = {
      kind: "s3",
      endpoint: "https://objects.example",
      bucket: "bucket",
      region: "us-east-1",
      accessKeyId: "test",
      secretAccessKey: "fixture",
    };
    await expect(
      selection.select("admin", {
        ...remote,
        endpoint: "http://objects.example",
      }),
    ).rejects.toThrow();
    await selection.select("admin", remote);
    expect((await selection.read()).s3?.secretAccessKey).toBe("fixture");
    expect(
      (await settings.read("core.objects")).values.secretAccessKey,
    ).toBeUndefined();
    await selection.select("admin", { kind: "local" });
    const root = join(dir, "objects");
    mkdirSync(root);
    const provider = await objectProvider(
      r,
      s3 ? { s3: await temporaryS3(root, cleanup) } : { root },
    );
    cleanup.push(provider.close);
    const expired = await provider.execute({
      op: "prepare",
      id: crypto.randomUUID(),
      method: "PUT",
      size: 1,
      expires: Date.now() - 1,
      token: "expired",
    });
    expect(
      (
        await fetch(expired.url!, {
          method: "PUT",
          body: "x",
          headers: { authorization: "Bearer expired" },
        })
      ).status,
    ).toBe(403);
    const large = 12 * 1024 ** 2,
      idLarge = crypto.randomUUID();
    for (const method of ["PUT", "GET"] as const) {
      const token = crypto.randomUUID(),
        expires = Date.now() + 30000;
      const { url } = await provider.execute({
        op: "prepare",
        id: idLarge,
        method,
        size: large,
        expires,
        token,
      });
      const res = await transfer(
        { id: idLarge, size: large, expires, token, url: url! },
        method === "PUT" ? new Uint8Array(large).fill(17) : undefined,
      );
      if (method === "GET") {
        let bytes = 0;
        for await (const part of res.body!) {
          if (part[0] !== 17) throw Error("bad bytes");
          bytes += part.length;
        }
        expect(bytes).toBe(large);
      }
    }
    await provider.execute({ op: "delete", id: idLarge });
    let offline = false,
      now = Date.now();
    const start = () =>
      fileStorage(
        r,
        db.db,
        {
          ...provider,
          execute(c: ObjectCommand) {
            if (offline && c.op === "delete") throw Error("offline");
            return provider.execute(c);
          },
        },
        { userBytes: 8, installationBytes: 10 },
        () => now,
      );
    let files = await start();
    cleanup.push(async () => files.close());
    const app = crypto.randomUUID(),
      other = crypto.randomUUID();
    const token = r.issue({
      name: app,
      user: "one",
      kind: "app",
      grants: new Set(
        ["upload", "confirm", "metadata", "download", "delete"].map(
          (k) => "bay.files.v1." + k,
        ),
      ),
      provides: new Set(),
    });
    const client = connect<FilesApi>(r.url, token);
    cleanup.push(async () => client.close());
    while (!client.ready) await Bun.sleep(5);
    const t = await client.call("bay.files.v1.upload", { size: 6 }),
      id = t.id;
    await expect(
      client.call("bay.files.v1.metadata", { id }),
    ).rejects.toThrow();
    await expect(
      files.handle("upload", { size: 3 }, "one", other),
    ).rejects.toThrow();
    await expect(
      files.handle("upload", { size: 5 }, "two", app),
    ).rejects.toThrow();
    await expect(files.selectStore(async () => {})).rejects.toThrow(
      "migration required",
    );
    const wrong = await fetch(t.url + "1", {
      method: "PUT",
      headers: { authorization: "Bearer " + t.token },
      body: "abcdef",
    });
    expect(wrong.status).toBe(403);
    expect((await transfer(t, "abcdef")).status).toBe(201);
    await expect(transfer(t, "abcdef")).rejects.toThrow();
    expect(await client.call("bay.files.v1.confirm", { id })).toEqual({
      id,
      size: 6,
    });
    await expect(
      files.handle("download", { id }, "two", app),
    ).rejects.toThrow();
    await expect(
      files.handle("download", { id }, "one", other),
    ).rejects.toThrow();
    await files.handle("grant", { id, installation: other }, "one");
    const shared = (await files.handle(
      "download",
      { id },
      "one",
      other,
    )) as Transfer;
    await expect(
      files.handle("delete", { id }, "one", other),
    ).rejects.toThrow();
    await files.handle("revoke", { id, installation: other }, "one");
    await expect(transfer(shared)).rejects.toThrow();
    r.revoke(token);
    files.close();
    files = await start();
    expect(await files.handle("list", {}, "one")).toHaveLength(1);
    const get = (await files.handle("download", { id }, "one")) as Transfer;
    expect(await (await transfer(get)).text()).toBe("abcdef");
    offline = true;
    await expect(files.handle("delete", { id }, "one")).rejects.toThrow();
    await expect(files.handle("download", { id }, "one")).rejects.toThrow();
    offline = false;
    files.close();
    files = await start();
    expect(await provider.execute({ op: "stat", id })).toEqual({
      missing: true,
    });
    const orphan = (await files.handle(
      "upload",
      { size: 8 },
      "one",
      other,
    )) as Transfer;
    await transfer(orphan, "12345678");
    now += 610000;
    await files.reconcile();
    expect(await provider.execute({ op: "stat", id: orphan.id })).toEqual({
      missing: true,
    });
    const race = await Promise.allSettled(
      [other, app].map((a) => files.handle("upload", { size: 8 }, "one", a)),
    );
    expect(race.filter((v) => v.status === "fulfilled")).toHaveLength(1);
  } finally {
    for (const fn of cleanup.reverse()) await fn();
  }
}
test("local file ownership, grants, quota and recovery", () => fixture());
test.skipIf(!process.env.BAY_S3_BIN)(
  "S3 file ownership, grants, quota and recovery",
  () => fixture(true),
  15000,
);

test.skipIf(!process.env.BAY_PG_BIN)(
  "PostgreSQL file charges, grants and cleanup",
  async () => {
    const pg = await temporaryPostgres(process.env.BAY_PG_BIN!);
    try {
      await fixture(false, await pg.database());
    } finally {
      pg.stop();
    }
  },
  20000,
);
