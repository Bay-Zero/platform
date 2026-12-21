import {
  configChanged,
  configRead,
  type ConfigSnapshot,
} from "@bay-zero/contracts";
import { events, type Topic } from "@bay-zero/contracts";
import { AsyncLocalStorage } from "node:async_hooks";
import {
  codes,
  limits,
  parseFrame,
  record,
  type Limits,
  type Params,
  type Request,
  type Response,
  type Client,
  type Operation,
} from "@bay-zero/contracts";
export class RpcError extends Error {
  constructor(public code: number) {
    super("RPC error " + code);
  }
}
export interface RemoteContext {
  traceparent?: string;
  caller: string;
  correlation: string;
  signal: AbortSignal;
  deadline: number;
}
export type Action = (input: Params, ctx: RemoteContext) => Promise<unknown>;
export function connect<
  C extends Record<keyof C, Operation<Params, unknown>> = Record<
    string,
    Operation<Params, unknown>
  >,
>(
  url: string,
  token: string,
  actions: Record<string, Action> = {},
  options: Partial<Limits> & { startup?: Promise<boolean> } = {},
  externalValidators: Record<string, (input: Params) => boolean> = {},
) {
  const { startup: gate, ...timing } = options;
  const startup = gate?.catch(() => false);
  const l = limits(timing);
  let initializing = false,
    firstOpen = true;
  const context = new AsyncLocalStorage<string>();
  let watch: ((config: ConfigSnapshot) => void) | undefined;
  let generation = 0;
  async function refresh() {
    const current = ++generation;
    const config = (await request(
      configRead,
      { input: {} },
      l.timeoutMs,
    )) as ConfigSnapshot;
    if (current === generation) watch?.(config);
    return config;
  }
  const subscriptions = new Map<string, (v: unknown) => void>();
  let stopped = false,
    ready = false,
    delay = l.reconnectMs,
    retry: Timer | undefined,
    ws: WebSocket;
  const pending = new Map<string, (result: Response | number) => void>(),
    active = new Map<string, AbortController>();
  function send(message: Request | Response) {
    const raw = JSON.stringify(message),
      bytes = Buffer.byteLength(raw);
    if (bytes > l.messageBytes || bytes + ws.bufferedAmount > l.queueBytes)
      throw new RpcError(codes.busy);
    ws.send(raw);
  }
  function request(
    method: string,
    params: Params,
    ms: number,
    signal?: AbortSignal,
  ) {
    return new Promise<unknown>((resolve, reject) => {
      if (signal?.aborted) return reject(new RpcError(codes.cancelled));
      if (pending.size >= l.pending) return reject(new RpcError(codes.busy));
      const id = crypto.randomUUID();
      const cancel = () => end(codes.cancelled);
      const timer = setTimeout(() => end(codes.timeout), ms);
      function end(result: Response | number) {
        if (!pending.delete(id)) return;
        clearTimeout(timer);
        signal?.removeEventListener("abort", cancel);
        if (typeof result === "number") {
          reject(new RpcError(result));
          if (result === codes.timeout || result === codes.cancelled)
            try {
              send({
                jsonrpc: "2.0",
                method: "bay.rpc.v1.cancel",
                params: { id },
              });
            } catch {}
        } else if ("error" in result) reject(new RpcError(result.error.code));
        else resolve(result.result);
      }
      pending.set(id, end);
      signal?.addEventListener("abort", cancel, { once: true });
      try {
        send({ jsonrpc: "2.0", method, params, id });
      } catch {
        end(codes.busy);
      }
    });
  }
  async function receive(socket: WebSocket, raw: string) {
    const msg = parseFrame(raw);
    if (!("method" in msg)) {
      pending.get(String(msg.id))?.(msg);
      return;
    }
    const { method, params: p, id } = msg;
    if (method === configChanged && id === undefined) {
      if (watch) await refresh();
      return;
    }
    if (!record(p)) throw Error();
    if (
      method === events.deliver &&
      id === undefined &&
      typeof p.topic === "string"
    ) {
      subscriptions.get(p.topic)?.(p.value);
      return;
    }
    if (method === "bay.rpc.v1.cancel") {
      active.get(String(p.id))?.abort();
      return;
    }
    if (
      typeof id !== "string" ||
      !Object.hasOwn(actions, method) ||
      typeof p.caller !== "string" ||
      typeof p.timeoutMs !== "number" ||
      (!record(p.input) && !Array.isArray(p.input))
    )
      throw Error();
    if (
      p.external === true &&
      (!Object.hasOwn(externalValidators, method) ||
        !externalValidators[method]!(p.input))
    ) {
      send({
        id,
        jsonrpc: "2.0",
        error: { code: codes.arguments, message: "invalid arguments" },
      });
      return;
    }
    const controller = new AbortController();
    active.set(id, controller);
    const timer = setTimeout(() => controller.abort(), p.timeoutMs);
    try {
      const input = p.input,
        caller = p.caller,
        deadline = performance.now() + p.timeoutMs;
      const result = await context.run(id, () =>
        actions[method]!(input, {
          caller,
          correlation: id,
          ...(typeof p.traceparent === "string" && {
            traceparent: p.traceparent,
          }),
          signal: controller.signal,
          deadline,
        }),
      );
      if (socket === ws && !controller.signal.aborted)
        send({ jsonrpc: "2.0", id, result: result ?? null });
    } catch {
      if (socket === ws && !controller.signal.aborted)
        send({
          jsonrpc: "2.0",
          id,
          error: { code: codes.failed, message: "failed" },
        });
    } finally {
      clearTimeout(timer);
      active.delete(id);
    }
  }
  function open() {
    const socket = (ws = new WebSocket(url, {
      headers: { Authorization: "Bearer " + token },
    }));
    socket.onopen = async () => {
      try {
        // Initial hooks can make authenticated outbound calls. Publish routes only
        // after successful startup. Reconnect restores subscriptions, never hooks.
        const initial = firstOpen;
        firstOpen = false;
        if (startup && initial) {
          initializing = true;
          const timeout = setTimeout(() => socket.close(), l.maxTimeoutMs);
          const ok = await startup.finally(() => clearTimeout(timeout));
          initializing = false;
          if (
            !ok ||
            stopped ||
            socket !== ws ||
            socket.readyState !== WebSocket.OPEN
          ) {
            stopped = true;
            socket.close();
            return;
          }
        }
        await request(
          "bay.rpc.v1.register",
          { methods: Object.keys(actions) },
          l.timeoutMs,
        );
        if (!initial) {
          for (const topic of subscriptions.keys()) {
            try {
              await request(
                events.subscribe,
                { input: { topic } },
                l.timeoutMs,
              );
            } catch (e) {
              if (e instanceof RpcError && e.code === codes.denied)
                subscriptions.delete(topic);
              else throw e;
            }
          }
          if (watch) await refresh();
        }
        if (socket === ws && !stopped) {
          ready = true;
          delay = l.reconnectMs;
        }
      } catch {
        socket.close();
      }
    };
    socket.onmessage = (e) => {
      receive(socket, e.data).catch(() => socket.close());
    };
    socket.onclose = () => {
      if (initializing) stopped = true;
      initializing = false;
      ready = false;
      for (const end of pending.values()) end(codes.unavailable);
      for (const controller of active.values()) controller.abort();
      if (!stopped) {
        retry = setTimeout(open, delay);
        delay = Math.min(l.maxReconnectMs, 2 * delay);
      }
    };
  }
  open();
  const client: Client<C> = {
    async call(method, input, opts = {}) {
      if (!ready && !initializing) throw new RpcError(codes.unavailable);
      const timeoutMs = Math.min(opts.timeoutMs ?? l.timeoutMs, l.maxTimeoutMs);
      if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0)
        throw new RpcError(codes.arguments);
      return (await request(
        method,
        { input, timeoutMs, parent: context.getStore() },
        timeoutMs,
        opts.signal,
      )) as C[typeof method]["output"];
    },
  };
  return {
    ...client,
    async watchConfiguration(listener: (snapshot: ConfigSnapshot) => void) {
      if ((!ready && !initializing) || context.getStore() || watch)
        throw new RpcError(codes.denied);
      watch = listener;
      try {
        await refresh();
      } catch (e) {
        watch = undefined;
        throw e;
      }
      return () => {
        watch = undefined;
        generation++;
      };
    },
    async subscribe<T>(topic: Topic<T>, listener: (value: T) => void) {
      if (
        (!ready && !initializing) ||
        context.getStore() ||
        subscriptions.has(topic.name)
      )
        throw new RpcError(codes.denied);
      subscriptions.set(topic.name, (v) => {
        if (topic.validate(v)) listener(v);
      });
      try {
        await request(
          events.subscribe,
          { input: { topic: topic.name } },
          l.timeoutMs,
        );
      } catch (e) {
        subscriptions.delete(topic.name);
        throw e;
      }
      return async () => {
        subscriptions.delete(topic.name);
        if (ready)
          await request(
            events.unsubscribe,
            { input: { topic: topic.name } },
            l.timeoutMs,
          );
      };
    },
    async publish<T>(topic: Topic<T>, value: T) {
      if (!ready && !initializing) throw new RpcError(codes.unavailable);
      if (!topic.validate(value)) throw new RpcError(codes.arguments);
      await request(
        events.publish,
        { input: { topic: topic.name, value }, parent: context.getStore() },
        l.timeoutMs,
      );
    },
    get initializing() {
      return initializing;
    },
    get ready() {
      return ready;
    },
    close() {
      stopped = true;
      initializing = false;
      ready = false;
      clearTimeout(retry);
      ws.close();
    },
  };
}
