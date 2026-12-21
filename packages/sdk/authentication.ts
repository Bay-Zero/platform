import type { LinkChange, LinkedIdentity } from "@bay-zero/contracts";
type Started = { attempt: string; current: string; target?: string };
type Account = {
  id: string;
  name: string;
  role: "Admin" | "User";
  active: boolean;
};
export function authentication(base: string) {
  const url = new URL(base);
  if (
    url.protocol !== "https:" &&
    !(
      url.protocol === "http:" &&
      ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)
    )
  )
    throw Error("HTTPS required");
  let session: string | undefined;
  async function request<T>(path: string, body?: object): Promise<T> {
    const response = await fetch(new URL(path, url), {
      redirect: "error",
      credentials: "same-origin",
      headers: {
        "Content-Type": "application/json",
        ...(session && { Authorization: "Bearer " + session }),
      },
      ...(body && { method: "POST", body: JSON.stringify(body) }),
    });
    if (!response.ok)
      throw Error("Authentication request failed (" + response.status + ")");
    return (await response.json()) as T;
  }
  async function login(path: string, body: object) {
    session = (await request<{ session?: string }>(path, body)).session;
  }
  return {
    begin: (client: string) =>
      request<{ attempt: string }>("/begin", { client }),
    complete: (
      client: string,
      attempt: string,
      name: string,
      password: string,
    ) => login("/complete", { client, attempt, name, password }),
    beginVerified: (client: string, authority: string) =>
      request<Started>("/verification/begin", { client, authority }),
    completeVerified: (client: string, attempt: string, proof: string) =>
      login("/verification/complete", { client, attempt, proof }),
    links: () => request<LinkedIdentity[]>("/identities", {}),
    beginChange: (change: LinkChange) =>
      request<Started>("/identities/begin", { change }),
    completeChange: (
      change: LinkChange,
      attempt: string,
      proof: string,
      newProof?: string,
    ) => request("/identities/complete", { change, attempt, proof, newProof }),
    validate: () => request<Account>("/session", {}),
    async revoke() {
      await request("/revoke", {});
      session = undefined;
    },
    registerEndpoint: (channel: string, token: string) =>
      request("/notifications/endpoint", { channel, token }),
    devices: () =>
      request<{ id: string; name: string; issued: number }[]>("/devices", {}),
    registerDevice: (name: string) =>
      request<{ id: string; token: string }>("/devices/register", { name }),
    renewDevice: (id: string, token: string) =>
      request<{ token: string }>("/devices/renew", { id, token }),
    revokeDevice: (id: string) => request("/devices/revoke", { id }),
  };
}
