import { join } from "node:path";
import { mkdir, rename, rm, stat } from "node:fs/promises";
import { objectMethod, type ObjectCommand } from "@bay-zero/contracts";
import { connect } from "@bay-zero/sdk";
import { S3Client } from "bun";
const {
  url,
  token,
  root,
  s3,
  maxBytes,
  maxTickets,
  maxStreams,
  port = 0,
  publicOrigin,
} = JSON.parse(await Bun.stdin.text());
if (!s3) await mkdir(root, { recursive: true, mode: 0o700 });
const bucket = s3 ? new S3Client({ ...s3, queueSize: 1 }) : undefined;
const path = (id: string) => join(root, id);
const object = (id: string) => bucket?.file("bay/" + id);
type Ticket = Extract<ObjectCommand, { op: "prepare" }>;
const tickets = new Map<string, Ticket>();
const writing = new Set<string>();
let streams = 0;
async function size(id: string) {
  const remote = object(id);
  if (remote)
    return (await remote.exists()) ? (await remote.stat()).size : undefined;
  try {
    return (await stat(path(id))).size;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return;
    throw e;
  }
}
async function remove(id: string) {
  if (writing.has(id)) throw Error("busy");
  for (const [key, t] of tickets) if (t.id === id) tickets.delete(key);
  const remote = object(id);
  if (remote) await remote.delete();
  else {
    await rm(path(id), { force: true });
    await rm(path(id) + ".part", { force: true });
  }
}
const server = Bun.serve({
  hostname: "127.0.0.1",
  port,
  maxRequestBodySize: maxBytes,
  async fetch(req) {
    const auth = req.headers.get("authorization");
    const key = auth?.startsWith("Bearer ") ? auth.slice(7) : "";
    const ticket = tickets.get(key);
    if (
      !ticket ||
      ticket.expires <= Date.now() ||
      req.method !== ticket.method ||
      new URL(req.url).pathname !== "/objects/" + ticket.id
    )
      return new Response(null, { status: 403 });
    if (streams >= maxStreams) return new Response(null, { status: 503 });
    tickets.delete(key);
    const { id } = ticket;
    const remote = object(id);
    if (req.method === "GET") {
      const file = remote ?? Bun.file(path(id));
      const reader = file.stream().getReader();
      streams++;
      let released = false;
      function release() {
        if (!released) {
          released = true;
          streams--;
        }
      }
      const stream = new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            const next = await reader.read();
            if (next.done) {
              release();
              controller.close();
            } else controller.enqueue(next.value);
          } catch (e) {
            release();
            controller.error(e);
          }
        },
        async cancel() {
          try {
            await reader.cancel();
          } finally {
            release();
          }
        },
      });
      return new Response(stream, {
        headers: {
          "Content-Length": String(ticket.size),
          "Cache-Control": "no-store",
          "Content-Type": "application/octet-stream",
        },
      });
    }
    if (
      writing.has(id) ||
      req.headers.get("content-length") !== String(ticket.size)
    )
      return new Response(null, { status: 400 });
    streams++;
    writing.add(id);
    try {
      if (ticket.size === 0) {
        if (remote) await remote.write(new Uint8Array());
        else await Bun.write(path(id) + ".part", new Uint8Array());
      } else {
        if (!req.body) throw Error();
        if (remote) await remote.write(new Response(req.body));
        else await Bun.write(path(id) + ".part", new Response(req.body));
      }
      if (!remote) await rename(path(id) + ".part", path(id));
      if ((await size(id)) !== ticket.size) throw Error();
      return new Response(null, { status: 201 });
    } catch {
      return new Response(null, { status: 500 });
    } finally {
      writing.delete(id);
      streams--;
    }
  },
  error() {
    return new Response(null, { status: 500 });
  },
});
connect(url, token, {
  [objectMethod]: async (params) => {
    const { command: c } = params as { command: ObjectCommand };
    if (!/^[a-f0-9-]{36}$/.test(c.id)) throw Error();
    if (c.op === "prepare") {
      for (const [key, t] of tickets)
        if (t.expires <= Date.now()) tickets.delete(key);
      if (tickets.size >= maxTickets || c.size > maxBytes) throw Error();
      tickets.set(c.token, c);
      return {
        url:
          (c.internal
            ? "http://127.0.0.1:" + server.port
            : (publicOrigin ?? "http://127.0.0.1:" + server.port)) +
          "/objects/" +
          c.id,
      };
    }
    if (c.op === "invalidate") {
      for (const [key, t] of tickets) if (t.id === c.id) tickets.delete(key);
      return {};
    }
    if (c.op === "delete") {
      await remove(c.id);
      return {};
    }
    if (writing.has(c.id)) throw Error("busy");
    const bytes = await size(c.id);
    return bytes === undefined ? { missing: true } : { size: bytes };
  },
});
