import {
  verificationMethods,
  continuityMethod,
  type ContinuityChallenge,
  record,
  type VerificationProvider,
} from "@bay-zero/contracts";
import { connect } from "@bay-zero/sdk";
import type { router } from "./index";
import type { configuration } from "./configuration";
import type { Installation } from "./registry";

const service = "core.authentication";
const configId = (authority: string) => "verification." + authority;
const pattern =
  /^verify\.([a-z][a-z0-9_]*)\.v1\.(begin|complete|attestContinuity)$/;
export function verificationRegistry(
  r: ReturnType<typeof router>,
  config: Awaited<ReturnType<typeof configuration>>,
  {
    challengeMs = 30000,
    now = Date.now,
  }: { challengeMs?: number; now?: () => number } = {},
) {
  if (!Number.isSafeInteger(challengeMs) || challengeMs <= 0)
    throw Error("invalid challenge duration");
  const changing = new Set<string>();
  const grants = new Set<string>();
  const token = r.issue({
    name: service,
    kind: "service",
    provides: new Set(),
    grants,
  });
  const client = connect(r.url, token);
  const methods = new Map<string, VerificationProvider>();
  const targets = new Map<string, string>();
  function attach(authority: string, id: string) {
    const names = verificationMethods(authority);
    grants.add(continuityMethod(authority));
    for (const name of Object.values(names)) grants.add(name);
    targets.set(authority, id);
    methods.set(authority, {
      available: () => Object.values(names).every((m) => r.ready(id, m)),
      async begin(input) {
        const value = await client.call(names.begin, input);
        if (typeof value !== "string") throw Error("invalid challenge");
        return value;
      },
      async complete(input) {
        const value = await client.call(names.complete, input);
        return record(value) &&
          typeof value.subject === "string" &&
          value.authority === authority
          ? { authority, subject: value.subject }
          : null;
      },
    });
  }
  return {
    methods,
    async restore(items: Installation[]) {
      for (const item of items)
        if (item.manifest.kind === "provider")
          for (const method of item.manifest.capabilities) {
            const authority = pattern.exec(method)?.[1];
            if (
              !authority ||
              authority === "password" ||
              methods.has(authority)
            )
              continue;
            try {
              const { values } = await config.read(configId(authority));
              if (values.installation === item.id) attach(authority, item.id);
            } catch (e) {
              if (!(e instanceof Error && e.message === "unknown schema"))
                throw e;
            }
          }
    },
    async migrate(
      authority: string,
      previous: string,
      item: Installation,
      actor: string,
    ) {
      if (
        changing.has(authority) ||
        targets.get(authority) !== previous ||
        item.id === previous ||
        item.manifest.kind !== "provider" ||
        !item.active
      )
        throw Error("denied");
      const method = continuityMethod(authority);
      const connection = r.providerConnection(previous, method);
      const required = Object.values(verificationMethods(authority));
      const check = () => {
        if (
          !connection ||
          r.providerConnection(previous, method) !== connection ||
          !required.every(
            (m) =>
              item.manifest.capabilities.includes(m) &&
              r.providerConnection(previous, m) === connection &&
              r.ready(item.id, m),
          )
        )
          throw Error("verification Provider unavailable");
        if (now() >= challenge.expires) throw Error("expired challenge");
      };
      const challenge: ContinuityChallenge = {
        authority,
        previous,
        replacement: item.id,
        nonce: crypto.randomUUID(),
        expires: now() + challengeMs,
      };
      check();
      changing.add(authority);
      try {
        const reply = await client.call(method, challenge, {
          timeoutMs: challengeMs,
        });
        check();
        if (
          !record(reply) ||
          reply.continuous !== true ||
          !Object.entries(challenge).every(([k, v]) => reply[k] === v)
        )
          throw Error("denied");
        try {
          await config.migrateAuthority(
            authority,
            previous,
            item.id,
            actor,
            check,
          );
        } catch (e) {
          if (e instanceof Error && e.message === "unknown commit outcome") {
            methods.delete(authority);
            targets.delete(authority);
          }
          throw e;
        }
        attach(authority, item.id);
      } finally {
        changing.delete(authority);
      }
    },
    async select(authority: string, item: Installation, actor: string) {
      if (
        changing.has(authority) ||
        !/^[a-z][a-z0-9_]*$/.test(authority) ||
        authority === "password" ||
        item.manifest.kind !== "provider" ||
        !Object.values(verificationMethods(authority)).every((m) =>
          item.manifest.capabilities.includes(m),
        )
      )
        throw Error("denied");
      changing.add(authority);
      try {
        await config.pinAuthority(authority, item.id, actor);
        if (targets.get(authority) !== item.id) attach(authority, item.id);
      } finally {
        changing.delete(authority);
      }
    },
    resolve(caller: string, method: string) {
      const authority = pattern.exec(method)?.[1];
      return authority && caller === service
        ? targets.get(authority)
        : undefined;
    },
    close() {
      client.close();
      r.revoke(token);
    },
  };
}
