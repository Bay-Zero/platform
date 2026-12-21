import { jobHandler } from "@bay-zero/sdk";
import { serve, action, text } from "../runtime";
import { started, type ProviderApi } from "../contracts";
await serve<ProviderApi>((sdk) => {
  let prefix = "",
    unwatch: (() => void) | undefined;
  return {
    async initialize() {
      unwatch = await sdk.watchConfiguration(({ values }) => {
        prefix = String(values.prefix ?? "");
      });
    },
    async start() {
      await sdk.publish(started, "started");
    },
    async shutdown() {
      unwatch?.();
    },
    actions: {
      "example.service.v1.echo": action(
        text,
        async (input) => prefix + input.text,
      ),
      "example.service.v1.provider": action(text, (input, signal) =>
        sdk.call("example.provider.v1.echo", input, {
          signal,
          timeoutMs: 3000,
        }),
      ),
      // No side effects. A real retryable handler would deduplicate using key.
      "example.service.v1.job": jobHandler(
        text,
        async ({ jobId, key, attempt, args }, signal) => {
          signal.throwIfAborted();
          if (!jobId || !key || !attempt || !args.text)
            throw Error("invalid job");
        },
      ),
    },
  };
});
