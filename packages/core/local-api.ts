import { web } from "./web";
import type { LinkChange } from "@bay-zero/contracts";
import { record } from "@bay-zero/contracts";
import { verifier, type identity } from "./identity";
import type { ServerWebSocket } from "bun";
type Session = { user: string; raw: string };
export function localApi(
  auth: Awaited<ReturnType<typeof identity>>,
  options: {
    port: number;
    maxBody: number;
    origin?: string;
    revalidateMs?: number;
  } = {
    port: 0,
    maxBody: 16384,
  },
  admin?: Awaited<ReturnType<typeof import("./administration").administration>>,
  external?: Awaited<ReturnType<typeof import("./external").externalApps>>,
  files?: Awaited<ReturnType<typeof import("./files").fileStorage>>,
  notices?: Awaited<ReturnType<typeof import("./notifications").notifications>>,
  diagnostics?: {
    workspace?: Awaited<ReturnType<typeof import("./frontends").frontends>>;
    updates?: Awaited<
      ReturnType<typeof import("./recovery/updates").updateManager>
    >;
    review?: ReturnType<typeof import("./recovery/hold").reviewQueue>;
    backups?: Awaited<
      ReturnType<typeof import("./recovery/backups").backupManager>
    >;
    audit: Awaited<ReturnType<typeof import("./audit").auditService>>;
    operations: Awaited<ReturnType<typeof import("./telemetry").telemetry>>;
  },
) {
  if (
    options.origin &&
    (!options.origin.startsWith("https://") ||
      new URL(options.origin).origin !== options.origin)
  )
    throw Error("invalid browser origin");
  const cookie = (value: string) =>
    Response.json(
      {},
      {
        headers: {
          "Cache-Control": "no-store",
          "Set-Cookie":
            "__Host-bay=" +
            value +
            "; Path=/; Secure; HttpOnly; SameSite=Strict" +
            (value ? "" : "; Max-Age=0"),
        },
      },
    );
  const peers = new Set<ServerWebSocket<Session>>();
  const streams = new Map<AbortController, { user: string; session: string }>();
  const unsubscribe = auth.onRevoke((user, session) => {
    for (const [ctrl, s] of streams)
      if (s.user === user && (!session || session === s.session)) ctrl.abort();
    for (const peer of peers)
      if (
        peer.data.user === user &&
        (!session || session === verifier(peer.data.raw))
      )
        peer.close(1008, "revoked");
  });
  const json = (data: unknown, status = 200) =>
    Response.json(data, { status, headers: { "Cache-Control": "no-store" } });
  const server = Bun.serve<Session>({
    hostname: "127.0.0.1",
    port: options.port,
    maxRequestBodySize: options.maxBody,
    async fetch(req, s) {
      if (req.method === "GET") {
        const pathname = new URL(req.url).pathname;
        const parts = /^\/app-frame\/([a-f0-9-]{36})\/([a-f0-9]{64})$/.exec(
          pathname,
        );
        if (parts && diagnostics?.workspace) {
          const session = req.headers
            .get("cookie")
            ?.match(/(?:^|; *)__Host-bay=([a-zA-Z0-9_-]+)/)?.[1];
          if (
            !session ||
            !options.origin ||
            req.headers.get("x-forwarded-proto") !== "https" ||
            req.headers.get("sec-fetch-dest") !== "iframe" ||
            req.headers.get("sec-fetch-site") !== "same-origin"
          )
            return json({}, 403);
          try {
            await auth.validate(session);
            return await diagnostics.workspace.frame(parts[1]!, parts[2]!);
          } catch {
            return json({}, 403);
          }
        }
        const asset = web(pathname);
        if (asset) return asset;
        if (pathname === "/bay-status")
          return json({ initialized: await auth.initialized() });
      }
      const origin = req.headers.get("origin");
      const browser = origin !== null;
      if (
        browser &&
        (!options.origin ||
          origin !== options.origin ||
          req.headers.get("x-forwarded-proto") !== "https")
      )
        return json({}, 403);
      if (!browser && req.headers.has("cookie")) return json({}, 403);
      const path = new URL(req.url).pathname;
      const header = req.headers.get("authorization");
      const raw = browser
        ? (req.headers
            .get("cookie")
            ?.match(/(?:^|; *)__Host-bay=([a-zA-Z0-9_-]+)/)?.[1] ?? "")
        : header?.startsWith("Bearer ")
          ? header.slice(7)
          : "";
      try {
        if (path === "/session" && req.method === "GET") {
          const user = await auth.validate(raw);
          if (req.headers.get("upgrade") === "websocket") {
            if (s.upgrade(req, { data: { user: user.id, raw } })) return;
            return json({}, 400);
          }
          return json(user);
        }
        if (req.method !== "POST") return json({}, 404);
        const download = /^\/files\/attachment\/([a-f0-9-]{36})$/.exec(path);
        if (files && download)
          return await files.attachment(
            download[1]!,
            (await auth.validate(raw)).id,
            req.signal,
          );
        const body: unknown = await req.json();
        if (!record(body)) return json({}, 400);
        function field(name: string) {
          if (!record(body) || typeof body[name] !== "string")
            throw Error("bad request");
          return body[name];
        }
        if (files && admin && path === "/admin/file-store") {
          const actor = await auth.validate(raw);
          if (actor.role !== "Admin") throw Error("denied");
          await files.selectStore(() => admin.objects.select(actor.id, body));
          return json({ restartRequired: true });
        }
        if (diagnostics?.workspace) {
          const apps = diagnostics.workspace;
          if (path.startsWith("/admin/frontend/"))
            return json(
              await apps.review(
                path.slice("/admin/frontend/".length),
                body,
                await auth.validate(raw),
              ),
            );
          if (path === "/workspace/list") {
            await auth.validate(raw);
            return json(await apps.list());
          }
          if (path === "/workspace/call") {
            const { id: user } = await auth.validate(raw);
            const ctrl = new AbortController();
            streams.set(ctrl, { user, session: verifier(raw) });
            try {
              return json(
                await apps.call(
                  body,
                  user,
                  AbortSignal.any([req.signal, ctrl.signal]),
                ),
              );
            } finally {
              streams.delete(ctrl);
            }
          }
        }
        if (diagnostics?.updates && path.startsWith("/admin/updates/"))
          return json(
            await diagnostics.updates(
              path.slice("/admin/updates/".length),
              body,
              await auth.validate(raw),
            ),
          );
        if (diagnostics?.review && path.startsWith("/admin/restore/"))
          return json(
            await diagnostics.review(
              path.slice("/admin/restore/".length),
              body,
              await auth.validate(raw),
            ),
          );
        if (diagnostics?.backups && path.startsWith("/admin/backups/")) {
          const actor = await auth.validate(raw);
          if (actor.role !== "Admin") throw Error("denied");
          const b = diagnostics.backups;
          if (path === "/admin/backups/list")
            return json({ signer: b.trusted, backups: await b.list() });
          if (path === "/admin/backups/create")
            return json(await b.create(actor.id, "protected"));
        }
        if (diagnostics && path.startsWith("/admin/audit/")) {
          const result = await diagnostics.audit.admin(
            path.slice("/admin/audit/".length),
            body,
            await auth.validate(raw),
          );
          return typeof result === "string"
            ? new Response(result, {
                headers: {
                  "Content-Type": "application/x-ndjson",
                  "Cache-Control": "no-store",
                },
              })
            : json(result);
        }
        if (diagnostics && path.startsWith("/admin/operations/")) {
          const account = await auth.validate(raw);
          if (account.role !== "Admin") throw Error("denied");
          const ops = diagnostics.operations;
          if (path === "/admin/operations/query")
            return json(await ops.query(body));
          if (path === "/admin/operations/stats") return json(ops.stats());
          if (path === "/admin/operations/live") {
            const ctrl = new AbortController();
            const stream = ops.stream(ctrl.signal);
            streams.set(ctrl, { user: account.id, session: verifier(raw) });
            const abort = () => ctrl.abort();
            const timer = setInterval(
              () => void auth.validate(raw).catch(abort),
              options.revalidateMs ?? 15000,
            );
            ctrl.signal.addEventListener(
              "abort",
              () => {
                clearInterval(timer);
                streams.delete(ctrl);
                req.signal.removeEventListener("abort", abort);
              },
              { once: true },
            );
            req.signal.addEventListener("abort", abort, { once: true });
            return new Response(stream, {
              headers: {
                "Content-Type": "application/x-ndjson",
                "Cache-Control": "no-store",
              },
            });
          }
        }
        if (
          admin &&
          (path.startsWith("/admin/") || path === "/providers/override")
        )
          return json(await admin.handle(path, body, await auth.validate(raw)));
        if (files && path.startsWith("/files/"))
          return json(
            await files.handle(
              path.slice(7),
              body,
              (await auth.validate(raw)).id,
            ),
          );
        if (external && path.startsWith("/external/"))
          return json(await external.handle(path, body, raw));
        if (notices && path === "/notifications/endpoint") {
          await notices.register(raw, field("channel"), field("token"));
          return json({});
        }
        switch (path) {
          case "/recovery/emergency":
            return json(
              await auth.emergency(
                field("token"),
                field("name"),
                field("password"),
              ),
            );
          case "/session":
            return json(await auth.validate(raw));
          case "/setup":
            return json(
              await auth.setup(
                field("token"),
                field("name"),
                field("password"),
              ),
            );
          case "/users":
            return json(
              await auth.create(raw, field("name"), field("password")),
            );
          case "/disable":
            await auth.disable(raw, field("id"));
            return json({});
          case "/identities":
            return json(await auth.links(raw));
          case "/identities/begin":
            return json(await auth.beginChange(raw, body.change as LinkChange));
          case "/identities/complete":
            await auth.completeChange(
              raw,
              body.change as LinkChange,
              field("attempt"),
              field("proof"),
              body.newProof === undefined ? undefined : field("newProof"),
            );
            return json({});
          case "/verification/begin":
            return json(
              await auth.beginVerified(field("client"), field("authority")),
            );
          case "/verification/complete": {
            const session = await auth.completeVerified(
              field("client"),
              field("attempt"),
              field("proof"),
            );
            return browser ? cookie(session) : json({ session });
          }
          case "/begin":
            return json({ attempt: await auth.begin(field("client")) });
          case "/complete": {
            const session = await auth.complete(
              field("client"),
              field("attempt"),
              field("name"),
              field("password"),
            );
            return browser ? cookie(session) : json({ session });
          }
          case "/recovery/issue":
            return json({
              code: await auth.issueRecovery(raw, field("password")),
            });
          case "/recovery/complete":
            await auth.recover(field("name"), field("code"), field("password"));
            return json({});
          case "/devices":
            return json(await auth.devices(raw));
          case "/devices/register":
            return json(await auth.registerDevice(raw, field("name")));
          case "/devices/renew":
            return json(
              await auth.renewDevice(raw, field("id"), field("token")),
            );
          case "/devices/revoke":
            await auth.revokeDevice(raw, field("id"));
            return json({});
          case "/revoke":
            await auth.revoke(raw);
            return browser ? cookie("") : json({});
          default:
            return json({}, 404);
        }
      } catch (e) {
        if (
          diagnostics &&
          /^\/(admin|files|devices|identities|recovery|external|verification|users|setup|complete|disable|revoke)(\/|$)/.test(
            path,
          )
        ) {
          const actor = raw ? await auth.validate(raw).catch(() => null) : null;
          const category = path.split("/")[1];
          await diagnostics.audit
            .failure(
              "http." + category,
              e instanceof Error && e.message === "denied"
                ? "denial"
                : "failure",
              actor?.id ?? null,
            )
            .catch(() => console.error("Mandatory audit unavailable"));
        }
        if (e instanceof Error && e.message === "denied") return json({}, 403);
        if (
          e instanceof SyntaxError ||
          (e instanceof Error && e.message === "bad request")
        )
          return json({}, 400);
        return json({}, 503);
      }
    },
    websocket: {
      maxPayloadLength: options.maxBody,
      open(ws) {
        peers.add(ws);
      },
      close(ws) {
        peers.delete(ws);
      },
      async message(ws, raw) {
        try {
          const { parseFrame } = await import("@bay-zero/contracts");
          const req = parseFrame(String(raw));
          if (
            !("method" in req) ||
            req.method !== "bay.users.v1.me" ||
            req.id === undefined
          )
            throw Error();
          const user = await auth.validate(ws.data.raw);
          ws.send(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: user }));
        } catch {
          ws.close(1008, "denied");
        }
      },
    },
  });
  return {
    url: "http://127.0.0.1:" + server.port,
    async close() {
      unsubscribe();
      for (const ctrl of streams.keys()) ctrl.abort();
      await server.stop(true);
    },
  };
}
