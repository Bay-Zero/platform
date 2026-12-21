import { configRead, configChanged } from "@bay-zero/contracts";
import { eventService } from "./events";
import { events } from "@bay-zero/contracts";
import { RpcError } from "@bay-zero/sdk";
import {
  codes,
  limits,
  parseFrame,
  record,
  methodPattern,
  type Id,
  type Limits,
  type Params,
  type Request,
  type Response,
} from "@bay-zero/contracts";
import type { ServerWebSocket } from "bun";
import type { Selector } from "./providers";
export interface Admission {
  version?: string;
  trace?: { traceId: string; parent: string };
  expectedProvider?: string;
  dispatch?: { target: string; origin: string };
  external?: boolean;
  expires?: number;
  namespace?: string;
  kind?: "app" | "service" | "provider";
  user?: string;
  name: string;
  provides: Set<string>;
  grants: Set<string>;
}
type Socket = ServerWebSocket<{
  identity: Admission;
  connection: string;
  registered: boolean;
  alive: boolean;
  calls: Map<Id, string>;
  load: number;
}>;
interface Pending {
  traceId: string;
  span: string;
  parentSpan?: string;
  started: number;
  parent: Pending | undefined;
  children: Set<string>;
  method: string;
  user: string | undefined;
  deadline: number;
  root: string;
  source: Socket;
  target: Socket | undefined;
  id: Id;
  timer: Timer;
  abort: AbortController;
}
export interface Invocation {
  version: string;
  external: boolean;
  traceId: string;
  span: string;
  parentSpan?: string;
  traceparent: string;
  origin: string;
  chain: string[];
  namespace: string;
  grants: ReadonlySet<string>;
  user: string | undefined;
  root: string;
  connection: string;
  caller: string;
  correlation: string;
  signal: AbortSignal;
}
type Handler = (input: Params, ctx: Invocation) => Promise<unknown>;
export function router(options: Partial<Limits> = {}) {
  const l = limits(options),
    tokens = new Map<string, Admission>(),
    peers = new Set<Socket>(),
    routes = new Map<string, Socket | Handler>(),
    pending = new Map<string, Pending>();
  // Keep the capability reserved across outages. An ordinary handler must
  // never receive a call intended for a disconnected Provider.
  const providers = new Map<string, Map<string, Socket>>();
  const externalValidators = new Map<string, (input: Params) => boolean>();
  let select: Selector | undefined;
  const backpressured = new Set<Socket>();
  function send(ws: Socket, message: Request | Response) {
    const raw = JSON.stringify(message),
      bytes = Buffer.byteLength(raw);
    let total = bytes;
    for (const peer of backpressured) total += peer.getBufferedAmount();
    if (
      bytes > l.messageBytes ||
      ws.getBufferedAmount() + bytes > l.queueBytes ||
      total > l.totalBytes ||
      ws.send(raw) === 0
    )
      ws.terminate();
    else if (ws.getBufferedAmount() > 0) backpressured.add(ws);
  }
  const connections = new Map<string, Socket>();
  const bus = eventService(l.pending, (connection, topic, user, value) => {
    const peer = connections.get(connection);
    const identity = peer?.data.identity;
    if (
      !peer ||
      !identity ||
      identity.user !== user ||
      !identity.grants.has(events.subscribe) ||
      !identity.grants.has("subscribe." + topic)
    )
      return;
    send(peer, {
      jsonrpc: "2.0",
      method: events.deliver,
      params: { topic, value },
    });
  });
  for (const [method, handler] of Object.entries(bus.handlers))
    routes.set(method, handler);
  function fail(ws: Socket, id: Id, code: number) {
    send(ws, {
      id,
      jsonrpc: "2.0",
      error: {
        code,
        message:
          Object.keys(codes).find(
            (k) => codes[k as keyof typeof codes] === code,
          ) ?? "failed",
      },
    });
  }
  type Observer = (record: import("@bay-zero/contracts").Observation) => void;
  let observer: Observer | undefined;
  function finish(key: string, response: Response | number) {
    const job = pending.get(key);
    if (!job) return;
    pending.delete(key);
    if (
      observer &&
      !job.method.startsWith("bay.database.") &&
      !job.method.startsWith("bay.operations.")
    ) {
      observer({
        kind: "trace",
        name: job.method,
        source: job.source.data.identity.name,
        reported: false,
        timestamp: Date.now(),
        traceparent: "00-" + job.traceId + "-" + job.span + "-00",
        ...(job.parentSpan && { parent: job.parentSpan }),
        durationMs: performance.now() - job.started,
        error: typeof response === "number" || "error" in response,
      });
    }
    job.parent?.children.delete(key);
    for (const child of job.children) finish(child, codes.cancelled);
    clearTimeout(job.timer);
    job.source.data.calls.delete(job.id);
    if (job.target) job.target.data.load--;
    if (typeof response === "number") {
      job.abort.abort();
      if (job.target && peers.has(job.target))
        send(job.target, {
          jsonrpc: "2.0",
          method: "bay.rpc.v1.cancel",
          params: { id: key },
        });
      if (peers.has(job.source)) fail(job.source, job.id, response);
    } else send(job.source, { ...response, id: job.id });
  }
  const listeners = new Set<(connection: string) => void>();
  function disconnect(ws: Socket) {
    if (!peers.delete(ws)) return;
    backpressured.delete(ws);
    connections.delete(ws.data.connection);
    bus.close(ws.data.connection);
    for (const listener of listeners) listener(ws.data.connection);
    for (const [method, target] of routes)
      if (target === ws) routes.delete(method);
    for (const sockets of providers.values()) {
      const id = ws.data.identity.name;
      if (sockets.get(id) === ws) sockets.delete(id);
    }
    for (const [key, p] of pending)
      if (p.source === ws || p.target === ws) finish(key, codes.unavailable);
  }
  function receive(ws: Socket, raw: string) {
    if (!peers.has(ws)) return;
    if ((ws.data.identity.expires ?? Infinity) <= Date.now()) {
      disconnect(ws);
      ws.terminate();
      return;
    }
    if (Buffer.byteLength(raw) > l.queueBytes) {
      ws.terminate();
      return;
    }
    const msg = parseFrame(raw);
    if (!("method" in msg)) {
      if (typeof msg.id === "string" && pending.get(msg.id)?.target === ws)
        finish(msg.id, msg);
      return;
    }
    const { method, id, params = {} } = msg;
    const { identity, calls } = ws.data;
    if (method === "bay.rpc.v1.cancel" && record(params)) {
      const key = calls.get(params.id as Id);
      if (key) finish(key, codes.cancelled);
      return;
    }
    if (id === undefined) return;
    if (calls.has(id)) {
      ws.terminate();
      return;
    }
    if (method === "bay.rpc.v1.register") {
      if (
        !record(params) ||
        !Array.isArray(params.methods) ||
        !params.methods.every(
          (m) =>
            typeof m === "string" &&
            methodPattern.test(m) &&
            identity.provides.has(m) &&
            !(
              identity.kind && /^bay\.(database|password|objects|rpc)\./.test(m)
            ) &&
            !routes.has(m) &&
            (identity.kind === "provider"
              ? !providers.get(m)?.has(identity.name)
              : !providers.has(m)),
        )
      )
        return fail(ws, id, codes.denied);
      ws.data.registered = true;
      for (const m of params.methods) {
        if (identity.kind === "provider") {
          const sockets = providers.get(m) ?? new Map<string, Socket>();
          sockets.set(identity.name, ws);
          providers.set(m, sockets);
        } else routes.set(m, ws);
      }
      send(ws, { id, jsonrpc: "2.0", result: true });
      return;
    }
    if (identity.kind && /^bay\.(database|password|objects|rpc)\./.test(method))
      return fail(ws, id, codes.denied);
    if (!identity.grants.has(method)) return fail(ws, id, codes.denied);
    const parentKey = record(params) ? params.parent : undefined;
    const parent =
      typeof parentKey === "string" ? pending.get(parentKey) : undefined;
    if (parentKey !== undefined && (!parent || parent.target !== ws))
      return fail(ws, id, codes.denied);
    if (parent && identity.user && identity.user !== parent.user)
      return fail(ws, id, codes.denied);
    const user = parent ? parent.user : identity.user;
    function allowed() {
      if (!identity.grants.has(method)) return false;
      let depth = 0;
      for (let current = parent; current; current = current.parent) {
        const grants = current.source.data.identity.grants;
        if (
          ++depth > l.pending ||
          !grants.has(current.method) ||
          (user && !grants.has(method))
        )
          return false;
      }
      return true;
    }
    if (!allowed()) return fail(ws, id, codes.denied);
    const candidates = providers.get(method);
    if (candidates && identity.kind !== "service")
      return fail(ws, id, codes.denied);
    const route = routes.get(method);
    if (!route && !candidates) return fail(ws, id, codes.unavailable);
    const target = typeof route === "function" ? undefined : route;
    if (
      identity.dispatch &&
      target?.data.identity.name !== identity.dispatch.target
    )
      return fail(ws, id, codes.unavailable);
    if (calls.size >= l.pending || (target && target.data.load >= l.pending))
      return fail(ws, id, codes.busy);
    const key = crypto.randomUUID(),
      abort = new AbortController();
    const requested =
      record(params) && typeof params.timeoutMs === "number"
        ? Math.min(l.maxTimeoutMs, Math.max(1, params.timeoutMs))
        : l.timeoutMs;
    const now = performance.now();
    const duration = Math.min(
      requested,
      parent ? Math.floor(parent.deadline - now) : requested,
    );
    if (duration <= 0) return fail(ws, id, codes.timeout);
    const timer = setTimeout(() => finish(key, codes.timeout), duration);
    const root = parent?.root ?? key;
    const source = parent ? pending.get(root)!.source.data.identity : identity;
    const origin = source.dispatch?.origin ?? source.name;
    function chain() {
      const ids = new Set<string>([origin]);
      for (let current = parent; current; current = current.parent)
        if (!current.source.data.identity.dispatch)
          ids.add(current.source.data.identity.name);
      ids.add(identity.name);
      return [...ids];
    }
    // Call handles are capabilities. Never expose them as trace identifiers.
    const traceId =
      parent?.traceId ??
      identity.trace?.traceId ??
      crypto.randomUUID().replaceAll("-", "");
    const span = crypto.randomUUID().replaceAll("-", "").slice(0, 16),
      parentSpan = parent?.span ?? identity.trace?.parent;
    const traceparent = "00-" + traceId + "-" + span + "-00";
    parent?.children.add(key);
    pending.set(key, {
      traceId,
      span,
      ...(parentSpan && { parentSpan }),
      started: now,
      id,
      source: ws,
      target,
      abort,
      timer,
      parent,
      children: new Set(),
      root,
      user,
      method,
      deadline: now + duration,
    });
    calls.set(id, key);
    const input =
      record(params) && record(params.input)
        ? params.input
        : record(params) && Array.isArray(params.input)
          ? params.input
          : params;
    if (
      identity.external &&
      typeof route === "function" &&
      !Object.hasOwn(bus.handlers, method)
    ) {
      try {
        if (!externalValidators.get(method)?.(input))
          return finish(key, codes.arguments);
      } catch {
        return finish(key, codes.arguments);
      }
    }
    const ctx = { caller: identity.name, correlation: key, traceparent };
    if (candidates) {
      const deadline = performance.now() + duration;
      void (async () => {
        const installation = await select?.(identity.name, method, user);
        const job = pending.get(key);
        if (!job) return;
        if (!allowed()) return finish(key, codes.denied);
        if (
          identity.expectedProvider &&
          installation !== identity.expectedProvider
        )
          return finish(key, codes.unavailable);
        const selected = installation
          ? candidates.get(installation)
          : undefined;
        if (!selected || !selected.data.identity.provides.has(method))
          return finish(key, codes.unavailable);
        if (selected.data.load >= l.pending) return finish(key, codes.busy);
        const remaining = Math.floor(deadline - performance.now());
        if (remaining <= 0) return finish(key, codes.timeout);
        job.target = selected;
        selected.data.load++;
        send(selected, {
          id: key,
          jsonrpc: "2.0",
          method,
          params: { input, ...ctx, timeoutMs: remaining },
        });
      })().catch(() => finish(key, codes.unavailable));
    } else if (typeof route === "function") {
      Promise.resolve()
        .then(() =>
          route(input, {
            ...ctx,
            namespace: identity.namespace ?? identity.name,
            version: identity.version ?? "unknown",
            external: !!identity.external,
            traceId,
            span,
            ...(parentSpan && { parentSpan }),
            origin,
            chain: chain(),
            grants: identity.grants,
            user,
            root,
            connection: ws.data.connection,
            signal: abort.signal,
          }),
        )
        .then((result) =>
          finish(key, { id: key, jsonrpc: "2.0", result: result ?? null }),
        )
        .catch((e) =>
          finish(key, e instanceof RpcError ? e.code : codes.failed),
        );
    } else if (route) {
      route.data.load++;
      send(route, {
        id: key,
        jsonrpc: "2.0",
        method,
        params: {
          input,
          ...ctx,
          external: !!identity.external,
          timeoutMs: duration,
        },
      });
    }
  }
  let external: ((token: string) => Promise<Admission | undefined>) | undefined;
  const server = Bun.serve<Socket["data"]>({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req, s) {
      const auth = req.headers.get("authorization");
      const identity = auth?.startsWith("Bearer ")
        ? new URL(req.url).pathname === "/external"
          ? await external?.(auth.slice(7))
          : tokens.get(auth.slice(7))
        : undefined;
      if (
        !identity ||
        req.headers.has("origin") ||
        !s.upgrade(req, {
          data: {
            identity,
            connection: crypto.randomUUID(),
            registered: false,
            alive: true,
            calls: new Map(),
            load: 0,
          },
        })
      )
        return new Response(null, { status: 403 });
    },
    websocket: {
      maxPayloadLength: l.messageBytes,
      backpressureLimit: l.queueBytes,
      closeOnBackpressureLimit: true,
      sendPings: false,
      idleTimeout: 0,
      open(ws) {
        peers.add(ws);
        connections.set(ws.data.connection, ws);
      },
      drain(ws) {
        backpressured.delete(ws);
      },
      close: disconnect,
      pong(ws) {
        ws.data.alive = true;
      },
      message(ws, raw) {
        try {
          if (typeof raw !== "string") throw Error();
          receive(ws, raw);
        } catch {
          ws.close(1008, "Invalid frame");
        }
      },
    },
  });
  const pulse = setInterval(() => {
    for (const peer of peers) {
      if (
        !peer.data.alive ||
        (peer.data.identity.expires ?? Infinity) <= Date.now()
      ) {
        disconnect(peer);
        peer.terminate();
      } else {
        peer.data.alive = false;
        peer.ping();
      }
    }
  }, l.heartbeatMs);
  return {
    url: "ws://127.0.0.1:" + server.port,
    configurationChanged(installation: string) {
      for (const peer of peers) {
        const { identity } = peer.data;
        if (
          identity.name === installation &&
          identity.grants.has(configRead) &&
          identity.grants.has(configChanged)
        )
          send(peer, { jsonrpc: "2.0", method: configChanged, params: {} });
      }
    },
    observe(fn: Observer | undefined) {
      observer = fn;
    },
    onDisconnect(fn: (connection: string) => void) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    external(handler: typeof external) {
      external = handler;
    },
    invalidateExternal(user?: string) {
      for (const ws of peers)
        if (
          ws.data.identity.external &&
          (!user || ws.data.identity.user === user)
        ) {
          disconnect(ws);
          ws.terminate();
        }
    },
    issue(identity: Admission) {
      const token = crypto.randomUUID();
      tokens.set(token, identity);
      return token;
    },
    revoke(token: string) {
      const identity = tokens.get(token);
      tokens.delete(token);
      for (const ws of peers)
        if (ws.data.identity === identity) {
          disconnect(ws);
          ws.terminate();
        }
    },
    configureProviders(resolve: Selector, methods: Iterable<string> = []) {
      for (const method of methods) {
        if (routes.has(method) || !methodPattern.test(method))
          throw Error("invalid capability");
        if (!providers.has(method)) providers.set(method, new Map());
      }
      select = resolve;
    },
    providerConnection(installation: string, method: string) {
      return providers.get(method)?.get(installation)?.data.connection;
    },
    ready(installation: string, method: string) {
      const direct = routes.get(method);
      return (
        providers.get(method)?.has(installation) ??
        (typeof direct !== "function" &&
          direct?.data.identity.name === installation)
      );
    },
    embed(
      method: string,
      handler: Handler,
      validateExternal?: (input: Params) => boolean,
    ) {
      if (
        providers.has(method) ||
        routes.has(method) ||
        !methodPattern.test(method)
      )
        throw Error("Invalid route");
      if (validateExternal) externalValidators.set(method, validateExternal);
      routes.set(method, handler);
      return () => {
        if (routes.get(method) === handler) {
          routes.delete(method);
          externalValidators.delete(method);
        }
      };
    },
    registered(name: string) {
      return [...peers].some(
        (ws) => ws.data.identity.name === name && ws.data.registered,
      );
    },
    has(method: string) {
      return routes.has(method);
    },
    disconnect(name: string) {
      for (const ws of peers)
        if (ws.data.identity.name === name) {
          disconnect(ws);
          ws.terminate();
        }
    },
    get connections() {
      return peers.size;
    },
    async stop() {
      clearInterval(pulse);
      for (const ws of peers) {
        disconnect(ws);
        ws.terminate();
      }
      await server.stop(true);
    },
  };
}
export * from "./storage";
export * from "./registry";
export * from "./password";
export * from "./identity";
export * from "./local-api";
export * from "./configuration";
export * from "./host";
export * from "./staging";
export * from "./runtime";
export * from "./providers";
export * from "./administration";
export * from "./objects";
export * from "./files";
