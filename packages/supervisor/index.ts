import { rotate } from "./rotation";
import { join } from "node:path";
import { readFile } from "node:fs/promises";
import { releases } from "./releases";
import { supervise } from "./process";
const root = process.env.BAY_ROOT ?? "/opt/bay-zero",
  recovery = join(root, "recovery");
const pins = JSON.parse(await readFile(join(recovery, "pins.json"), "utf8"));
const manager = await releases(join(root, "platform"), "platform", pins);
const action = process.argv[2] ?? "run";
switch (action) {
  case "rotate": {
    const [target, key, envelope] = process.argv.slice(3);
    if ((target !== "platform" && target !== "supervisor") || !key || !envelope)
      throw Error("expected target, public key and signed active envelope");
    await rotate(
      root,
      target,
      await readFile(key, "utf8"),
      JSON.parse(await readFile(envelope, "utf8")),
    );
    break;
  }
  case "status":
    console.log(JSON.stringify(await manager.state()));
    break;
  case "rollback":
    await manager.rollback();
    break;
  case "safe":
  case "normal":
    await manager.safe(action === "safe");
    break;
  case "run": {
    const supervisor = supervise(manager, recovery, {
      ...process.env,
      BAY_DATA: join(root, "data"),
    });
    for (const signal of ["SIGTERM", "SIGINT"] as const)
      process.once(signal, () => void supervisor.stop());
    await supervisor.run();
    break;
  }
  default:
    throw Error("invalid recovery command");
}
