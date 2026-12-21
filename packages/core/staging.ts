import { bunExecutable } from "./executable";
import { createHash } from "node:crypto";
import { join, resolve, relative, isAbsolute } from "node:path";
import {
  mkdir,
  readFile,
  readdir,
  copyFile,
  rename,
  rm,
  lstat,
} from "node:fs/promises";
import { parseManifest, type Manifest } from "@bay-zero/contracts";
import { hostBudget, launch, runtimeDefaults, type Budget } from "./host";
type Source = { directory: string } | { git: string; revision: string };
async function git(cwd: string, args: string[]) {
  const child = Bun.spawn(
    [
      "git",
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "protocol.ext.allow=never",
      ...args,
    ],
    {
      cwd,
      env: {
        PATH: process.env.PATH,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_TERMINAL_PROMPT: "0",
      },
      stdout: "ignore",
      stderr: "ignore",
    },
  );
  if ((await child.exited) !== 0) throw Error("git staging failed");
}
async function snapshot(path: string, dest?: string) {
  const hash = createHash("sha256");
  async function walk(dir: string) {
    for (const file of (await readdir(join(path, dir))).sort()) {
      if (dest && (file === ".git" || file === "node_modules")) continue;
      const key = join(dir, file),
        src = join(path, key),
        stat = await lstat(src);
      if (stat.isDirectory()) {
        if (dest) await mkdir(join(dest, key));
        await walk(key);
      } else if (stat.isFile()) {
        if (dest) await copyFile(src, join(dest, key));
        hash.update(JSON.stringify([key, stat.mode & 0o111, stat.size]));
        const stream = Bun.file(src).stream();
        for await (const chunk of stream) hash.update(chunk);
      } else throw Error("unsupported staged file");
    }
  }
  await walk("");
  return hash.digest("hex");
}
export function staging(
  root: string,
  build: Budget = { ...runtimeDefaults, memory: 512 * 1024 ** 2 },
  host = hostBudget(),
) {
  const staged = new Map<
    string,
    { path: string; revision: string; manifest: Manifest }
  >();
  let building = false;
  return {
    async prepare(source: Source) {
      const id = crypto.randomUUID(),
        path = join(root, "staging", id);
      await mkdir(path, { recursive: true, mode: 0o700 });
      try {
        if ("directory" in source) {
          const rel = relative(resolve(source.directory), resolve(path));
          if (!isAbsolute(rel) && !rel.startsWith(".."))
            throw Error("staging inside source");
          await snapshot(source.directory, path);
        } else {
          if (
            !/^[a-f0-9]{40}$/.test(source.revision) ||
            !(
              /^(https:\/\/|file:\/\/)/.test(source.git) ||
              isAbsolute(source.git)
            )
          )
            throw Error("pinned Git source required");
          await git(path, ["init", "--quiet"]);
          await git(path, [
            "fetch",
            "--depth=1",
            "--no-tags",
            "--",
            source.git,
            source.revision,
          ]);
          await git(path, ["checkout", "--detach", source.revision]);
          await rm(join(path, ".git"), { recursive: true });
        }
        const revision = await snapshot(path);
        const manifest = parseManifest(
          await readFile(join(path, "bay.json"), "utf8"),
        );
        staged.set(id, { path, revision, manifest });
        return { id, revision, manifest: structuredClone(manifest) };
      } catch (e) {
        await rm(path, { recursive: true, force: true });
        throw e;
      }
    },
    async approve(id: string, revision: string, grants: string[]) {
      const entry = staged.get(id);
      if (
        !entry ||
        entry.revision !== revision ||
        entry.manifest.permissions.some((k) => !grants.includes(k)) ||
        grants.some((k) => !entry.manifest.permissions.includes(k))
      )
        throw Error("approval mismatch");
      if (building) throw Error("build capacity");
      building = true;
      try {
        if ((await snapshot(entry.path)) !== revision)
          throw Error("source changed");
        staged.delete(id);
        if (entry.manifest.build) {
          const cmd = entry.manifest.build.map((arg, i) =>
            !i && arg === "bun" ? bunExecutable() : arg,
          );
          const release = host.reserve(id, build);
          try {
            const child = launch(id, entry.path, cmd, build);
            child.stdin.end();
            await Promise.all([
              child.stdout.pipeTo(new WritableStream()),
              child.stderr.pipeTo(new WritableStream()),
            ]);
            if ((await child.exited) !== 0) throw Error("build failed");
          } finally {
            release();
          }
        }
        const parent = join(root, "deployments", entry.manifest.kind + "s");
        await mkdir(parent, { recursive: true });
        const target = join(parent, id);
        await rename(entry.path, target);
        return { id, path: target, manifest: entry.manifest, grants, revision };
      } finally {
        building = false;
      }
    },
  };
}
