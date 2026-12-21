export function providerCommand(
  kind: "sqlite" | "postgres" | "password" | "files",
) {
  return process.env.BAY_COMPILED === "1"
    ? [process.execPath, "--" + kind]
    : [process.execPath, import.meta.dir + "/../" + kind + "/index.ts"];
}
export function bunExecutable() {
  return process.env.BAY_COMPILED === "1"
    ? (process.env.BAY_BUN ?? "/usr/local/bin/bun")
    : process.execPath;
}
