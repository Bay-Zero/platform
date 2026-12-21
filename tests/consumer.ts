import type { Operation, Client } from "@bay-zero/contracts";
interface Api {
  "bay.users.v1.lookup": Operation<{ id: string }, { name: string }>;
}
export async function consume(client: Client<Api>) {
  const user = await client.call("bay.users.v1.lookup", { id: "x" });
  // @ts-expect-error unknown method
  await client.call("bay.users.v2.lookup", { id: "x" });
  // @ts-expect-error wrong input
  await client.call("bay.users.v1.lookup", { id: 1 });
  return user.name satisfies string;
}
