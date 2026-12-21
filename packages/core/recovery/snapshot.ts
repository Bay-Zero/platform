import { createHash, type KeyObject } from "node:crypto";
import { transfer } from "@bay-zero/sdk";
import { credential } from "../identity";
import type { objectProvider } from "../objects";
import type { storage } from "../storage";
import type { Frame } from "./logical";
import { decryptToStaging, encryptBackup } from "./archive";
type Provider = Awaited<ReturnType<typeof objectProvider>>;
type Database = ReturnType<typeof storage>;
type Metadata = {
  format: 1;
  release: string;
  created: number;
  configurationKeys: string;
  scopes: "all";
};
const encode = (value: unknown) => Buffer.from(JSON.stringify(value) + "\n");
async function ticket(
  store: Provider,
  id: string,
  size: number,
  method: "GET" | "PUT",
  ttl: number,
) {
  const token = credential(),
    expires = Date.now() + ttl;
  const { url } = await store.execute({
    op: "prepare",
    internal: true,
    id,
    size,
    method,
    token,
    expires,
  });
  if (!url || new URL(url).hostname !== "127.0.0.1")
    throw Error("private transfer required");
  return { url, id, size, expires, token };
}
function object(frame: Frame) {
  if (
    frame.kind !== "row" ||
    frame.table !== "core.files" ||
    frame.row.state !== "ready"
  )
    return;
  const { id, size } = frame.row;
  if (
    typeof id !== "string" ||
    !/^[a-f0-9-]{36}$/.test(id) ||
    typeof size !== "number" ||
    !Number.isSafeInteger(size) ||
    size < 0
  )
    throw Error("bad file reference");
  return { id, size };
}
export async function backup(
  db: Database,
  store: Provider,
  options: {
    release: string;
    configurationKeys: string;
    directory: string;
    recipient: string;
    signer: KeyObject;
    age?: string;
    ticketMs?: number;
  },
) {
  return db.exclusive(async (io) => {
    async function* frames() {
      const header: Metadata = {
        format: 1,
        release: options.release,
        configurationKeys: options.configurationKeys,
        created: Date.now(),
        scopes: "all",
      };
      yield encode(header);
      const digest = createHash("sha256");
      for await (const frame of io.snapshot()) {
        const line = encode(frame);
        digest.update(line);
        yield line;
        const file = object(frame);
        if (!file) continue;
        const response = await transfer(
          await ticket(
            store,
            file.id,
            file.size,
            "GET",
            options.ticketMs ?? 600000,
          ),
        );
        let bytes = 0;
        const hash = createHash("sha256");
        for await (const chunk of response.body!) {
          bytes += chunk.byteLength;
          hash.update(chunk);
          for (let offset = 0; offset < chunk.length; offset += 65536)
            yield encode({
              chunk: Buffer.from(
                chunk.subarray(offset, offset + 65536),
              ).toString("base64"),
            });
        }
        if (bytes !== file.size) throw Error("incomplete object");
        yield encode({ checksum: hash.digest("hex") });
      }
      yield encode({ kind: "complete", digest: digest.digest("hex") });
    }
    return encryptBackup(
      options.directory,
      options.recipient,
      frames(),
      options.signer,
      options.age,
    );
  });
}
async function* lines(stream: ReadableStream<Uint8Array>, max: number) {
  let data = "";
  const decoder = new TextDecoder("utf8", { fatal: true });
  for await (const chunk of stream) {
    data += decoder.decode(chunk, { stream: true });
    let i;
    while ((i = data.indexOf("\n")) !== -1) {
      if (i > max) throw Error("oversized frame");
      yield JSON.parse(data.slice(0, i));
      data = data.slice(i + 1);
    }
    if (data.length > max) throw Error("oversized frame");
  }
  if (data + decoder.decode()) throw Error("truncated frame");
}
export async function restoreSnapshot(
  db: Database,
  store: Provider,
  options: {
    archive: string;
    trusted: string;
    identity: Uint8Array;
    release: string;
    age?: string;
    ticketMs?: number;
    maxFrame?: number;
  },
) {
  let header: Metadata | undefined;
  const ttl = options.ticketMs ?? 600000;
  await db.exclusive(async (io) => {
    await decryptToStaging(
      options.archive,
      options.trusted,
      options.identity,
      async (stream) => {
        const input = lines(stream, options.maxFrame ?? 1048576);
        const next = async () => {
          const x = await input.next();
          if (x.done) throw Error("incomplete snapshot");
          return x.value;
        };
        const meta = await next();
        if (
          meta.format !== 1 ||
          meta.release !== options.release ||
          meta.scopes !== "all" ||
          typeof meta.configurationKeys !== "string"
        )
          throw Error("incompatible archive");
        header = meta;
        let expected: string | undefined;
        async function* frames(): AsyncGenerator<Frame> {
          for (;;) {
            const frame = await next();
            if (frame.kind === "complete") {
              expected = frame.digest;
              return;
            }
            const file = object(frame);
            if (file) {
              let remaining = file.size;
              if (
                (await store.execute({ op: "stat", id: file.id })).missing !==
                true
              )
                throw Error("existing object");
              const body = new ReadableStream<Uint8Array>({
                async pull(controller) {
                  if (!remaining) {
                    controller.close();
                    return;
                  }
                  const data = Buffer.from((await next()).chunk, "base64");
                  if (!data.length || data.length > remaining)
                    throw Error("invalid file length");
                  remaining -= data.length;
                  controller.enqueue(data);
                },
              });
              await transfer(
                await ticket(store, file.id, file.size, "PUT", ttl),
                file.size ? body : new Uint8Array(),
              );
              const end = await next();
              const response = await transfer(
                await ticket(store, file.id, file.size, "GET", ttl),
              );
              const hash = createHash("sha256");
              for await (const part of response.body!) hash.update(part);
              if (hash.digest("hex") !== end.checksum)
                throw Error("file checksum mismatch");
            }
            yield frame;
          }
        }
        await io.restore(frames());
        if (!(await input.next()).done) throw Error("unexpected data");
        const hash = createHash("sha256");
        for await (const frame of io.snapshot()) hash.update(encode(frame));
        if (hash.digest("hex") !== expected)
          throw Error("database checksum mismatch");
      },
      options.age,
    );
  });
  if (!header) throw Error("no metadata");
  return header as Metadata;
}
