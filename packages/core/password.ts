import { providerCommand } from "./executable";
import {
  createVerifier,
  verifyPassword,
  type PasswordApi,
} from "@bay-zero/contracts";
import { connect } from "@bay-zero/sdk";
import type { router } from "./index";
const defaults = {
  memoryCost: 32768,
  timeCost: 3,
  parallel: 2,
  startupMs: 5000,
};
export async function passwordProvider(
  r: ReturnType<typeof router>,
  options: Partial<typeof defaults> = {},
) {
  const limits = { ...defaults, ...options };
  if (!Object.values(limits).every((v) => Number.isSafeInteger(v) && v > 0))
    throw Error("invalid limits");
  const methods = new Set([createVerifier, verifyPassword]);
  const token = r.issue({
    name: "password",
    provides: methods,
    grants: new Set(),
  });
  const core = r.issue({
    name: "authentication",
    provides: new Set(),
    grants: new Set(methods),
  });
  const child = Bun.spawn(providerCommand("password"), {
    stdin: "pipe",
    env: { BUN_CONFIG_NO_LOAD_ENV: "1" },
  });
  child.stdin.write(JSON.stringify({ token, url: r.url, ...limits }));
  child.stdin.end();
  const client = connect<PasswordApi>(r.url, core);
  async function close() {
    client.close();
    r.revoke(core);
    r.revoke(token);
    child.kill();
    await child.exited;
  }
  try {
    const end = performance.now() + limits.startupMs;
    while (!r.has(createVerifier) || !r.has(verifyPassword) || !client.ready) {
      if (child.exitCode !== null || performance.now() > end)
        throw Error("password startup failed");
      await Bun.sleep(5);
    }
    return { client, close };
  } catch (e) {
    await close();
    throw e;
  }
}
