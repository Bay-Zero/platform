import type { Action } from "@bay-zero/sdk";
import type { Client } from "@bay-zero/contracts";
import { record, type ConfigSnapshot } from "@bay-zero/contracts";
import { createPublicKey, verify, createHash } from "node:crypto";
export type ConfigApi = {
  "bay.configuration.v1.read": { input: {}; output: ConfigSnapshot };
};
function challenge(v: unknown) {
  if (
    !record(v) ||
    typeof v.nonce !== "string" ||
    typeof v.purpose !== "string"
  )
    throw Error("invalid challenge");
  return JSON.stringify(["bay-example-key-v1", v.purpose, v.nonce]);
}
export function verification(sdk: Client<ConfigApi>): Record<string, Action> {
  return {
    "verify.examplekey.v1.begin": async (input, ctx) => {
      if (ctx.caller !== "core.authentication") throw Error("denied");
      return challenge(input);
    },
    "verify.examplekey.v1.complete": async (input, ctx) => {
      if (
        ctx.caller !== "core.authentication" ||
        !record(input) ||
        typeof input.proof !== "string"
      )
        return null;
      const { values } = await sdk.call("bay.configuration.v1.read", {});
      if (
        typeof values.publicKey !== "string" ||
        !values.publicKey.startsWith("-----BEGIN PUBLIC KEY-----")
      )
        return null;
      const key = createPublicKey(values.publicKey);
      if (
        key.asymmetricKeyType !== "ed25519" ||
        !verify(
          null,
          Buffer.from(challenge(input)),
          key,
          Buffer.from(input.proof, "base64"),
        )
      )
        return null;
      return {
        authority: "examplekey",
        subject: createHash("sha256")
          .update(key.export({ format: "der", type: "spki" }))
          .digest("hex"),
      };
    },
  };
}
