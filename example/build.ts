import { join } from "node:path";
import { mkdir, copyFile } from "node:fs/promises";
import { parseManifest } from "@bay-zero/contracts";
export const components = ["Provider", "Service", "App"] as const;
export async function buildExamples(output: string) {
  for (const path of components) {
    const source = join(import.meta.dir, path),
      dir = join(output, path);
    const manifest = parseManifest(
      await Bun.file(join(source, "bay.json")).text(),
    );
    await mkdir(dir, { recursive: true });
    const result = await Bun.build({
      entrypoints: [join(source, "main.ts")],
      target: "bun",
      outdir: dir,
    });
    if (!result.success) throw new AggregateError(result.logs, path);
    await copyFile(join(source, "bay.json"), join(dir, "bay.json"));
    if (path !== "App")
      await copyFile(join(source, "schema.json"), join(dir, "schema.json"));
    if (manifest.frontend)
      await copyFile(
        join(source, manifest.frontend),
        join(dir, manifest.frontend),
      );
  }
}
if (import.meta.main) await buildExamples(join(import.meta.dir, "dist"));
