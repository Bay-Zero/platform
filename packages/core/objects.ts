import { providerCommand } from "./executable";
import {
  objectMethod,
  type ObjectApi,
  type ObjectCommand,
} from "@bay-zero/contracts";
import { connect } from "@bay-zero/sdk";
import type { router } from "./index";
const defaults = {
  maxBytes: 1024 ** 3,
  maxTickets: 256,
  maxStreams: 4,
  startupMs: 5000,
};
export type Store =
  | { root: string; s3?: never }
  | {
      root?: never;
      s3: {
        endpoint: string;
        bucket: string;
        accessKeyId: string;
        secretAccessKey: string;
        region: string;
      };
    };
export async function objectProvider(
  r: ReturnType<typeof router>,
  store: Store,
  options: Partial<typeof defaults> & {
    publicOrigin?: string;
    port?: number;
  } = {},
) {
  const limits = { ...defaults, ...options };
  for (const key of Object.keys(defaults) as (keyof typeof defaults)[])
    if (!Number.isSafeInteger(limits[key]) || limits[key] <= 0)
      throw Error("invalid object limits");
  if (
    options.port !== undefined &&
    (!Number.isInteger(options.port) ||
      options.port < 0 ||
      options.port > 65535)
  )
    throw Error("invalid port");
  if (
    options.publicOrigin &&
    (!options.publicOrigin.startsWith("https://") ||
      new URL(options.publicOrigin).origin !== options.publicOrigin)
  )
    throw Error("HTTPS required");
  if (store.s3) {
    const endpoint = new URL(store.s3.endpoint);
    if (
      endpoint.protocol !== "https:" &&
      !(endpoint.protocol === "http:" && endpoint.hostname === "127.0.0.1")
    )
      throw Error("HTTPS required");
  }
  const methods = new Set([objectMethod]);
  const token = r.issue({
    name: "objects",
    provides: methods,
    grants: new Set(),
  });
  const core = r.issue({
    name: "files",
    provides: new Set(),
    grants: new Set(methods),
  });
  const child = Bun.spawn(providerCommand("files"), {
    stdin: "pipe",
    env: { BUN_CONFIG_NO_LOAD_ENV: "1" },
  });
  child.stdin.write(JSON.stringify({ ...store, ...limits, token, url: r.url }));
  child.stdin.end();
  const client = connect<ObjectApi>(r.url, core);
  async function close() {
    client.close();
    r.revoke(core);
    r.revoke(token);
    child.kill();
    await child.exited;
  }
  const deadline = performance.now() + limits.startupMs;
  while (!r.has(objectMethod) || !client.ready) {
    if (child.exitCode !== null || performance.now() > deadline) {
      await close();
      throw Error("File Provider unavailable");
    }
    await Bun.sleep(5);
  }
  return {
    close,
    pid: child.pid,
    maxBytes: limits.maxBytes,
    origin: options.publicOrigin,
    execute: (command: ObjectCommand) => client.call(objectMethod, { command }),
  };
}
