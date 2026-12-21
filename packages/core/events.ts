import { events, record, codes, methodPattern } from "@bay-zero/contracts";
import { RpcError } from "@bay-zero/sdk";
import type { Invocation } from "./index";
export function eventService(
  limit: number,
  send: (
    connection: string,
    topic: string,
    user: string | undefined,
    value: unknown,
  ) => void,
) {
  const subscriptions = new Map<string, Set<string>>();
  const topic = (params: unknown) => {
    if (
      !record(params) ||
      typeof params.topic !== "string" ||
      !methodPattern.test(params.topic)
    )
      throw new RpcError(codes.arguments);
    return params.topic;
  };
  return {
    close(connection: string) {
      subscriptions.delete(connection);
    },
    handlers: {
      [events.subscribe]: async (params: unknown, ctx: Invocation) => {
        const name = topic(params);
        if (
          !ctx.grants.has("subscribe." + name) ||
          ctx.root !== ctx.correlation
        )
          throw new RpcError(codes.denied);
        const set = subscriptions.get(ctx.connection) ?? new Set<string>();
        if (set.size >= limit && !set.has(name)) throw new RpcError(codes.busy);
        set.add(name);
        subscriptions.set(ctx.connection, set);
      },
      [events.unsubscribe]: async (params: unknown, ctx: Invocation) => {
        subscriptions.get(ctx.connection)?.delete(topic(params));
      },
      [events.publish]: async (params: unknown, ctx: Invocation) => {
        const name = topic(params);
        if (
          !record(params) ||
          !("value" in params) ||
          !name.startsWith(ctx.namespace + ".") ||
          !ctx.grants.has("publish." + name)
        )
          throw new RpcError(codes.denied);
        for (const [id, set] of subscriptions)
          if (set.has(name)) send(id, name, ctx.user, params.value);
      },
    },
  };
}
