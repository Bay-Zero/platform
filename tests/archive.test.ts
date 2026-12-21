import { temporaryS3 } from "./s3-fixture";
import { temporaryPostgres } from "./postgres-fixture";
import { configuration } from "@bay-zero/core";
import { fileSettings } from "../packages/core/file-settings";
import { hostRestore } from "../packages/core/recovery/restore";
import { generateKeyPairSync } from "node:crypto";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, rmSync, readdirSync } from "node:fs";
import { test, expect } from "bun:test";
import {
  encryptBackup,
  decryptToStaging,
  fingerprint,
} from "../packages/core/recovery/archive";
test.skipIf(!process.env.BAY_AGE_BIN)(
  "archive encryption, interruption and authenticated recovery",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "bay-archive-"));
    const bin = process.env.BAY_AGE_BIN!,
      age = join(bin, "age");
    const key = () =>
      Bun.spawnSync([join(bin, "age-keygen")], { stderr: "ignore" }).stdout;
    const identity = key(),
      pub = Bun.spawnSync([join(bin, "age-keygen"), "-y"], { stdin: identity })
        .stdout.toString()
        .trim();
    const pair = generateKeyPairSync("ed25519"),
      trusted = fingerprint(pair.publicKey);
    const data = "private state".repeat(8192);
    async function* source(fail = false) {
      yield Buffer.from(data);
      if (fail) throw Error("interrupted");
      yield Buffer.from(data);
    }
    try {
      await expect(
        encryptBackup(root, pub, source(true), pair.privateKey, age),
      ).rejects.toThrow();
      expect(readdirSync(root)).toEqual([]);
      const { path } = await encryptBackup(
        root,
        pub,
        source(),
        pair.privateKey,
        age,
      );
      const blob = await Bun.file(path).bytes();
      expect(Buffer.from(blob).includes("private state")).toBe(false);
      let result = "";
      const consume = async (stream: ReadableStream<Uint8Array>) => {
        result = await new Response(stream).text();
      };
      await expect(
        decryptToStaging(path, "other", identity, consume, age),
      ).rejects.toThrow("untrusted");
      await decryptToStaging(path, trusted, identity, consume, age);
      expect(result === data + data).toBe(true);
      await expect(
        decryptToStaging(path, trusted, key(), consume, age),
      ).rejects.toThrow();
      await Bun.write(path, blob.slice(0, -5));
      await expect(
        decryptToStaging(path, trusted, identity, consume, age),
      ).rejects.toThrow();
    } finally {
      identity.fill(0);
      rmSync(root, { recursive: true, force: true });
    }
  },
);
import { backup, restoreSnapshot } from "../packages/core/recovery/snapshot";
import {
  bootstrap,
  router,
  fileStorage,
  objectProvider,
  hostKeys,
} from "@bay-zero/core";
import { transfer } from "@bay-zero/sdk";
import type { Transfer } from "@bay-zero/contracts";
for (const remote of [false, true])
  test.skipIf(
    !process.env.BAY_AGE_BIN ||
      (remote && (!process.env.BAY_PG_BIN || !process.env.BAY_S3_BIN)),
  )(
    remote
      ? "recover PostgreSQL and S3 archive with both source services offline"
      : "signed snapshot restores logical rows, encrypted bootstrap material and file bytes",
    async () => {
      const root = mkdtempSync(join(tmpdir(), "bay-snapshot-"));
      const bin = process.env.BAY_AGE_BIN!,
        age = join(bin, "age");
      const identity = Bun.spawnSync([join(bin, "age-keygen")], {
        stderr: "ignore",
      }).stdout;
      const recipient = Bun.spawnSync([join(bin, "age-keygen"), "-y"], {
        stdin: identity,
      })
        .stdout.toString()
        .trim();
      const signer = generateKeyPairSync("ed25519");
      const cleanup: (() => unknown)[] = [];
      const sourceStops: (() => unknown)[] = [];
      async function create(
        n: string,
        uri?: string,
        store?: Parameters<typeof objectProvider>[1],
      ) {
        const stops = n === "src" ? sourceStops : cleanup;
        const r = router();
        stops.push(() => r.stop());
        const b = await bootstrap(r, uri ?? join(root, n + ".sqlite"));
        stops.push(b.close);
        const objects = await objectProvider(
          r,
          store ?? { root: join(root, n) },
        );
        stops.push(objects.close);
        return {
          db: b.db,
          objects,
          async files() {
            const files = await fileStorage(r, b.db, objects);
            stops.push(files.close);
            return files;
          },
        };
      }
      try {
        const pg = remote
          ? await temporaryPostgres(process.env.BAY_PG_BIN!)
          : undefined;
        if (pg) sourceStops.push(pg.stop);
        const s3 = remote
          ? await temporaryS3(join(root, "s3"), sourceStops)
          : undefined;
        const src = await create(
            "src",
            await pg?.database(),
            s3 ? { s3 } : undefined,
          ),
          dst = await create("dst");
        const files = await src.files(),
          owner = "user",
          app = crypto.randomUUID();
        const bytes = Buffer.alloc(1024 * 1024 + 5, 23);
        const t = (await files.handle(
          "upload",
          { size: bytes.length },
          owner,
          app,
        )) as Transfer;
        await transfer(t, bytes);
        await files.handle("confirm", { id: t.id }, owner, app);
        const keys = hostKeys(root);
        if (s3) {
          const settings = await configuration(src.db, keys, {
            database: "postgres",
          });
          const store = await fileSettings(settings, root);
          // The loopback test server speaks HTTP. Keep the persisted production setting HTTPS.
          await store.select("admin", {
            ...s3,
            kind: "s3",
            endpoint: "https://offline.invalid",
          });
        }
        const configurationKeys = await Bun.file(
          join(root, "configuration.keys"),
        ).text();
        const release = "test";
        const archive = await backup(src.db, src.objects, {
          age,
          recipient,
          release,
          signer: signer.privateKey,
          directory: root,
          configurationKeys,
        });
        while (sourceStops.length) await sourceStops.pop()!();
        const host = hostRestore(join(root, "empty"), release);
        const token = await host.issue();
        const input = {
          age,
          archive: archive.path,
          identity,
          trusted: fingerprint(signer.publicKey),
        };
        await expect(host.stage("wrong", input)).rejects.toThrow(
          "invalid restore token",
        );
        const id = await host.stage(token, input);
        await expect(host.stage(token, input)).rejects.toThrow();
        expect(
          await Bun.file(join(root, "empty", "data", "bay.sqlite")).exists(),
        ).toBe(false);
        await host.activate(id);
        expect(
          await Bun.file(join(root, "empty", "data", "bay.sqlite")).exists(),
        ).toBe(true);
        await expect(host.activate(id)).rejects.toThrow("existing data");
        const data = join(root, "empty", "data");
        const activated = await create("activated", join(data, "bay.sqlite"), {
          root: join(data, "objects"),
        });
        const settings = await configuration(activated.db, hostKeys(data), {
          database: "sqlite",
        });
        expect((await (await fileSettings(settings, data)).read()).root).toBe(
          join(data, "objects"),
        );
        const restoredFiles = await activated.files();
        const response = await restoredFiles.attachment(
          t.id,
          owner,
          AbortSignal.timeout(5000),
        );
        expect(Buffer.from(await response.arrayBuffer()).equals(bytes)).toBe(
          true,
        );
        const meta = await restoreSnapshot(dst.db, dst.objects, {
          age,
          archive: archive.path,
          identity,
          trusted: fingerprint(signer.publicKey),
          release,
        });
        expect(meta.configurationKeys === configurationKeys).toBe(true);
        const restored = await dst.files();
        const get = (await restored.handle(
          "download",
          { id: t.id },
          owner,
        )) as Transfer;
        expect(
          Buffer.from(await (await transfer(get)).arrayBuffer()).equals(bytes),
        ).toBe(true);
      } finally {
        identity.fill(0);
        for (const close of sourceStops.reverse()) await close();
        for (const close of cleanup.reverse()) await close();
        rmSync(root, { recursive: true, force: true });
      }
    },
    20000,
  );
