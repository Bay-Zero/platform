import { createVerifier, verifyPassword, record } from "@bay-zero/contracts";
import { connect } from "@bay-zero/sdk";
const { url, token, memoryCost, timeCost, parallel } = JSON.parse(
  await Bun.stdin.text(),
);
let pending = 0;
async function bounded<T>(fn: () => Promise<T>) {
  if (pending >= parallel) throw Error("busy");
  pending++;
  try {
    return await fn();
  } finally {
    pending--;
  }
}
connect(url, token, {
  [createVerifier]: async (input) => {
    if (!record(input) || typeof input.password !== "string") throw Error();
    const password = input.password;
    return bounded(() =>
      Bun.password.hash(password, {
        algorithm: "argon2id",
        memoryCost,
        timeCost,
      }),
    );
  },
  [verifyPassword]: async (input) => {
    if (
      !record(input) ||
      typeof input.password !== "string" ||
      typeof input.verifier !== "string"
    )
      throw Error();
    const { password, verifier } = input;
    return bounded(() => Bun.password.verify(password, verifier, "argon2id"));
  },
});
