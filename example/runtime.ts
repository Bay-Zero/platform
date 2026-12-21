import { connect, runLifecycle, type Action } from "@bay-zero/sdk";
import { record, type Params, type Operation } from "@bay-zero/contracts";

export const empty = (v: unknown) => record(v) && Object.keys(v).length === 0;
export const text = (v: unknown): v is { text: string } =>
  record(v) &&
  typeof v.text === "string" &&
  v.text.length > 0 &&
  v.text.length <= 2048 &&
  Object.keys(v).length === 1;
export const byId = (v: unknown): v is { id: string } =>
  record(v) &&
  typeof v.id === "string" &&
  /^[a-f0-9-]{36}$/.test(v.id) &&
  Object.keys(v).length === 1;
export function action<T extends Params>(
  valid: (input: unknown) => input is T,
  run: (input: T, signal: AbortSignal) => Promise<unknown>,
) {
  const handler: Action = async (input, ctx) => {
    if (!valid(input)) throw Error("invalid input");
    return run(input, ctx.signal);
  };
  return Object.assign(handler, { valid });
}
export function noArgs(run: () => Promise<unknown>) {
  const handler: Action = async (input) => {
    if (!empty(input)) throw Error("expected empty object");
    return run();
  };
  return Object.assign(handler, { valid: empty });
}
type Definition = {
  actions: Record<string, Action & { valid?: (input: unknown) => boolean }>;
  initialize?: () => Promise<void>;
  start?: () => Promise<void>;
  shutdown?: () => Promise<void>;
};
export async function serve<
  C extends Record<keyof C, Operation<Params, unknown>> = {},
>(
  define: (
    client: ReturnType<typeof connect<C>>,
    namespace: string,
  ) => Definition,
) {
  const { url, token, namespace } = JSON.parse(await Bun.stdin.text());
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  // Hold registration until all lifecycle hooks have finished starting.
  const startup = Promise.withResolvers<boolean>();
  const handlers: Record<string, Action> = {};
  const validators: Record<string, (input: Params) => boolean> = {};
  const client = connect<C>(
    url,
    token,
    handlers,
    { startup: startup.promise },
    validators,
  );
  const component = define(client, namespace);
  for (const [method, handler] of Object.entries(component.actions)) {
    handlers[method] = async (input, ctx) => {
      if (controller.signal.aborted) throw Error("unavailable");
      ctx.signal.throwIfAborted();
      return handler(input, ctx);
    };
    // Each public action validates its input again for local callers.
    if (handler.valid) validators[method] = handler.valid;
  }
  await runLifecycle(
    {
      async initialize() {
        const end = performance.now() + 10000;
        while (!client.initializing) {
          controller.signal.throwIfAborted();
          if (performance.now() > end) throw Error("registration timeout");
          await Bun.sleep(10);
        }
        await component.initialize?.();
      },
      async start() {
        await component.start?.();
      },
      async shutdown() {
        try {
          await component.shutdown?.();
        } finally {
          client.close();
        }
      },
    },
    controller,
    (state) => {
      startup.resolve(state);
    },
  );
}
