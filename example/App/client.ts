// Trusted host-side clients only. Never bundle these credentials into the App frame.
import { authentication, connect } from "@bay-zero/sdk";
import type { LinkChange } from "@bay-zero/contracts";
import type { ServiceApi } from "../contracts";
type Auth = ReturnType<typeof authentication>;
type Proof = (challenge: string) => Promise<string>;

export async function passwordLogin(
  base: string,
  name: string,
  password: string,
) {
  const auth = authentication(base),
    client = crypto.randomUUID();
  const { attempt } = await auth.begin(client);
  await auth.complete(client, attempt, name, password);
  return auth;
}
export async function verifiedLogin(base: string, proof: Proof) {
  const auth = authentication(base),
    client = crypto.randomUUID();
  const { attempt, current } = await auth.beginVerified(client, "examplekey");
  await auth.completeVerified(client, attempt, await proof(current));
  return auth;
}
export async function changeLink(
  auth: Auth,
  change: LinkChange,
  current: Proof,
  target?: Proof,
) {
  const challenge = await auth.beginChange(change);
  if (change.operation === "link" && (!challenge.target || !target))
    throw Error("new identity proof required");
  await auth.completeChange(
    change,
    challenge.attempt,
    await current(challenge.current),
    challenge.target && target ? await target(challenge.target) : undefined,
  );
  return auth.links();
}
export async function registerTestDevice(auth: Auth) {
  const { id, token } = await auth.registerDevice("example");
  const renewed = await auth.renewDevice(id, token);
  await auth.registerEndpoint("example", "example-device");
  return {
    id,
    token: renewed.token,
    devices: await auth.devices(),
    revoke: () => auth.revokeDevice(id),
  };
}
// Alternative external connection for an enrolled App. Its credential is separate from a user session.
export async function externalEcho(url: string, token: string, text: string) {
  const endpoint = new URL(url);
  if (
    endpoint.protocol !== "wss:" ||
    endpoint.pathname !== "/external" ||
    endpoint.search ||
    endpoint.hash ||
    endpoint.username ||
    endpoint.password ||
    !token
  )
    throw Error("invalid external endpoint");
  const client = connect<ServiceApi>(url, token);
  try {
    const end = performance.now() + 5000;
    while (!client.ready) {
      if (performance.now() > end) throw Error("connection timeout");
      await Bun.sleep(10);
    }
    return await client.call("example.service.v1.echo", { text });
  } finally {
    client.close();
  }
}
