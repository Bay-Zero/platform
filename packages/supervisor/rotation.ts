import { join } from "node:path";
import { readFile } from "node:fs/promises";
import {
  persist,
  releases,
  verifyRelease,
  type Pins,
  type Target,
} from "./releases";

// Offline host operation. The caller must stop the service and updater first.
export async function rotate(
  root: string,
  target: Target,
  publicKey: string,
  envelope: { manifest: string; signature: string },
) {
  if (target !== "platform" && target !== "supervisor")
    throw Error("unknown target");
  const path = join(root, "recovery", "pins.json");
  const pins: Pins = JSON.parse(await readFile(path, "utf8"));
  const next = { ...pins, [target]: publicKey };
  const manager = await releases(join(root, "platform"), target, pins);
  const s = await manager.state();
  if (!s.active || s.previous || s.staged || s.trial || s.testing)
    throw Error("finish update first");
  const current = await manager.check(s.active);
  if (current.signed.manifest !== envelope.manifest)
    throw Error("active manifest required");
  verifyRelease(target, next, envelope);
  // Each rename is durable. A crash before publishing the new pins leaves the old signature valid.
  await persist(current.path + ".json", {
    ...current.signed,
    transition: envelope.signature,
  });
  await persist(path, next);
}
