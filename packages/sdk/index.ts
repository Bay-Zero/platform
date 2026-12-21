import type { Client, Operation, Params } from "@bay-zero/contracts";
export interface Context<
  C extends Record<keyof C, Operation<Params, unknown>>,
> {
  sdk: Client<C>;
  signal: AbortSignal;
}
export interface Hooks<T> {
  initialize(ctx: T): Promise<void>;
  start(ctx: T): Promise<void>;
  shutdown(ctx: T): Promise<void>;
}
// Cleanup also runs after partial initialization. Readiness is withdrawn before teardown.
export async function runLifecycle<T extends { signal: AbortSignal }>(
  hooks: Hooks<T>,
  ctx: T,
  ready: (state: boolean) => void,
) {
  try {
    ctx.signal.throwIfAborted();
    await hooks.initialize(ctx);
    ctx.signal.throwIfAborted();
    await hooks.start(ctx);
    ctx.signal.throwIfAborted();
    const stopped = new Promise<void>((resolve) =>
      ctx.signal.addEventListener("abort", () => resolve(), { once: true }),
    );
    ready(true);
    await stopped;
  } finally {
    try {
      ready(false);
    } finally {
      await hooks.shutdown(ctx);
    }
  }
}
export * from "./transport";
export * from "./table";
export * from "./authentication";
export * from "./files";
export * from "./jobs";
