import { record } from "./manifest";
export type Id = string | number;
export type Params = Record<string, unknown> | unknown[];
export interface Request {
  jsonrpc: "2.0";
  id?: Id;
  method: string;
  params?: Params;
}
export interface Failure {
  code: number;
  message: string;
  data?: unknown;
}
export type Response = { jsonrpc: "2.0"; id: Id } & (
  { result: unknown } | { error: Failure }
);
export const codes = {
  invalid: -32600,
  arguments: -32602,
  failed: -32603,
  denied: -32001,
  unavailable: -32002,
  timeout: -32003,
  busy: -32004,
  cancelled: -32005,
  uncertain: -32006,
  conflict: -32007,
  expired: -32008,
  quota: -32009,
} as const;
export const methodPattern =
  /^[a-zA-Z][\w-]*(\.[a-zA-Z][\w-]*)*\.v[1-9]\d*\.[a-zA-Z]\w*$/;
export function parseFrame(raw: string): Request | Response {
  const x: unknown = JSON.parse(raw);
  if (record(x) && x.jsonrpc === "2.0") {
    const id = typeof x.id === "string" || Number.isSafeInteger(x.id);
    if ("method" in x) {
      if (
        typeof x.method === "string" &&
        methodPattern.test(x.method) &&
        (!("id" in x) || id) &&
        (!("params" in x) || record(x.params) || Array.isArray(x.params)) &&
        !("result" in x) &&
        !("error" in x)
      )
        return x as unknown as Request;
    } else if (
      id &&
      !("params" in x) &&
      (("result" in x && !("error" in x)) ||
        (!("result" in x) &&
          record(x.error) &&
          Number.isSafeInteger(x.error.code) &&
          typeof x.error.message === "string"))
    )
      return x as unknown as Response;
  }
  throw new Error("Invalid RPC envelope");
}
export interface Operation<Input extends Params, Output> {
  input: Input;
  output: Output;
}
export interface Client<C extends Record<keyof C, Operation<Params, unknown>>> {
  call<K extends keyof C & string>(
    method: K,
    input: C[K]["input"],
    options?: { signal?: AbortSignal; timeoutMs?: number },
  ): Promise<C[K]["output"]>;
}
