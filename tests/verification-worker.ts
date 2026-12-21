import { connect } from "@bay-zero/sdk";
import { verificationMethods, record } from "@bay-zero/contracts";
const { url, token, secret } = JSON.parse(await Bun.stdin.text());
const methods = verificationMethods("demo");
const pending = new Map<string, string>();
connect(url, token, {
  [methods.begin]: async (p) => {
    if (
      !record(p) ||
      typeof p.nonce !== "string" ||
      typeof p.purpose !== "string"
    )
      throw Error();
    pending.set(p.nonce, p.purpose);
    return p.nonce;
  },
  [methods.complete]: async (p) => {
    if (
      !record(p) ||
      typeof p.nonce !== "string" ||
      pending.get(p.nonce) !== p.purpose
    )
      return null;
    pending.delete(p.nonce);
    if (p.proof !== secret + p.nonce) return null;
    return { authority: "demo", subject: "verified-user" };
  },
});
