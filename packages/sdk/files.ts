import type { Transfer } from "@bay-zero/contracts";
export async function transfer(
  ticket: Transfer,
  body?: NonNullable<RequestInit["body"]>,
  signal?: AbortSignal,
) {
  const url = new URL(ticket.url);
  if (
    (url.protocol !== "https:" &&
      !(url.protocol === "http:" && url.hostname === "127.0.0.1")) ||
    url.pathname !== "/objects/" + ticket.id ||
    ticket.expires <= Date.now()
  )
    throw Error("invalid transfer");
  const response = await fetch(url, {
    headers: {
      Authorization: "Bearer " + ticket.token,
      ...(body !== undefined && { "Content-Length": String(ticket.size) }),
    },
    redirect: "error",
    credentials: "omit",
    ...(signal && { signal }),
    ...(body !== undefined ? { method: "PUT", body } : { method: "GET" }),
  });
  if (!response.ok) throw Error("transfer failed " + response.status);
  return response;
}
