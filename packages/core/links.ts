import {
  record,
  type LinkedIdentity,
  type LinkChange,
  type VerificationProvider,
  type VerificationPurpose,
} from "@bay-zero/contracts";
import { randomBytes } from "node:crypto";
export type Methods = ReadonlyMap<string, VerificationProvider>;
export const identityKey = (id: LinkedIdentity) =>
  id.authority === "password"
    ? "password:" + id.subject
    : JSON.stringify([id.authority, id.subject]);
function valid(id: unknown): id is LinkedIdentity {
  return (
    record(id) &&
    typeof id.authority === "string" &&
    /^[a-z][a-z0-9_]*$/.test(id.authority) &&
    typeof id.subject === "string" &&
    id.subject.length > 0 &&
    id.subject.length <= 512 &&
    !id.subject.includes("\0")
  );
}
export function changeKey(change: LinkChange) {
  if (
    !change ||
    !["link", "unlink"].includes(change.operation) ||
    !valid(change.current) ||
    !valid(change.target)
  )
    throw Error("denied");
  return JSON.stringify([
    change.operation,
    identityKey(change.current),
    identityKey(change.target),
  ]);
}
export function verification(
  methods: Methods,
  limits: { attemptMs: number; maxAttempts: number },
  now: () => number,
) {
  const random = () => randomBytes(32).toString("base64url");
  function challenge(authority: string, purpose: VerificationPurpose) {
    const provider = methods.get(authority);
    if (authority !== "password" && !provider) throw Error("denied");
    const request = { nonce: random(), purpose };
    return {
      async begin() {
        return provider ? provider.begin(request) : "password";
      },
      async complete(proof: string) {
        if (
          !provider ||
          methods.get(authority) !== provider ||
          typeof proof !== "string" ||
          !proof
        )
          throw Error("denied");
        const identity = await provider.complete({ ...request, proof });
        if (
          methods.get(authority) !== provider ||
          !valid(identity) ||
          identity.authority !== authority
        )
          throw Error("denied");
        return identity;
      },
    };
  }
  type Attempt = {
    binding: string;
    operation: string;
    expires: number;
    current: ReturnType<typeof challenge>;
    target?: ReturnType<typeof challenge>;
  };
  const pending = new Map<string, Attempt>();
  return {
    async begin(
      binding: string,
      operation: string,
      authority: string,
      target?: string,
    ) {
      const time = now();
      for (const [id, value] of pending)
        if (value.expires <= time) pending.delete(id);
      if (pending.size >= limits.maxAttempts) throw Error("capacity");
      const id = random();
      const entry: Attempt = {
        binding,
        operation,
        expires: time + limits.attemptMs,
        current: challenge(
          authority,
          operation === "login" ? "login" : "reauthenticate",
        ),
        ...(target && { target: challenge(target, "link") }),
      };
      pending.set(id, entry);
      try {
        return {
          attempt: id,
          current: await entry.current.begin(),
          target: await entry.target?.begin(),
        };
      } catch (e) {
        pending.delete(id);
        throw e;
      }
    },
    take(id: string, binding: string, operation: string) {
      const entry = pending.get(id);
      pending.delete(id);
      if (
        !entry ||
        entry.expires <= now() ||
        entry.binding !== binding ||
        entry.operation !== operation
      )
        throw Error("denied");
      return entry;
    },
  };
}
