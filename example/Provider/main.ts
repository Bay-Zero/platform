import { serve, action, text } from "../runtime";
import { record, type DeliveryResult } from "@bay-zero/contracts";
import { verification, type ConfigApi } from "./verification";

await serve<ConfigApi>((sdk) => ({
  actions: {
    "example.provider.v1.echo": action(text, async (input) => input.text),
    ...verification(sdk),
    // No real issuer exists in this reference. Never falsely attest continuity.
    "verify.examplekey.v1.attestContinuity": async () => {
      throw Error("continuity unavailable");
    },
    "notify.example.v1.deliver": async (
      input,
      ctx,
    ): Promise<DeliveryResult> => {
      if (
        ctx.caller !== "core.notifications" ||
        !record(input) ||
        typeof input.message !== "string" ||
        typeof input.key !== "string"
      )
        throw Error("invalid delivery");
      // Explicit simulator endpoint. No actual network delivery or credential logging.
      return input.token === "example-device" ? "delivered" : "invalid";
    },
  },
}));
