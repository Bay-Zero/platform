import { methodPattern } from "@bay-zero/contracts";
import type { configuration } from "./configuration";
import type { registry } from "./registry";

type Config = Awaited<ReturnType<typeof configuration>>;
type Records = Awaited<ReturnType<typeof registry>>;
export type Selection = { service: string; method: string; provider: string };
export type Selector = (
  service: string,
  method: string,
  user?: string,
) => Promise<string | undefined>;

// The setting is private to Core. Service configuration cannot write this key.
const key = (service: string, method: string) =>
  JSON.stringify(["provider", service, method]);

export function providerSettings(config: Config, records: Records) {
  async function authorize({ service, method, provider }: Selection) {
    const items = await records.list();
    const caller = items.find((i) => i.id === service);
    const target = items.find((i) => i.id === provider);
    if (
      !methodPattern.test(method) ||
      (service === "core.notifications"
        ? !/^notify\.[a-z][a-z0-9_]*\.v1\.deliver$/.test(method)
        : caller?.manifest.kind !== "service" ||
          !caller.grants.includes(method)) ||
      target?.manifest.kind !== "provider" ||
      !target.manifest.capabilities.includes(method)
    )
      throw Error("denied");
  }
  const resolve: Selector = async (service, method, user) => {
    const result = await config.read(key(service, method), user);
    const id = result.values.installation;
    return typeof id === "string" ? id : undefined;
  };
  return {
    resolve,
    async select(
      actor: { admin: boolean; user?: string; actor?: string },
      choice: Selection,
      allowOverride?: boolean,
    ) {
      if (!actor.admin && (!actor.user || allowOverride !== undefined))
        throw Error("denied");
      await authorize(choice);
      const id = key(choice.service, choice.method);
      if (actor.admin && !actor.user)
        await config.register(id, {
          version: 1,
          fields: {
            installation: { type: "string", user: true, required: true },
          },
        });
      await config.write(
        id,
        actor,
        { installation: choice.provider },
        allowOverride === undefined
          ? undefined
          : allowOverride
            ? ["installation"]
            : [],
      );
    },
  };
}
