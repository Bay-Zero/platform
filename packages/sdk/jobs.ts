import { record, type JobInput } from "@bay-zero/contracts";
import type { Action } from "./transport";
export function jobHandler<T>(
  validate: (args: unknown) => args is T,
  run: (input: JobInput<T>, signal: AbortSignal) => Promise<void>,
): Action {
  return async (input, ctx) => {
    if (
      ctx.caller !== "core.jobs" ||
      !record(input) ||
      typeof input.jobId !== "string" ||
      typeof input.attempt !== "string" ||
      typeof input.key !== "string" ||
      !validate(input.args)
    )
      throw Error("invalid job");
    await run(
      {
        jobId: input.jobId,
        attempt: input.attempt,
        key: input.key,
        args: input.args,
      },
      ctx.signal,
    );
    return null;
  };
}
