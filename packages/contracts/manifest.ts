import { valid, validRange } from "semver";
export interface Manifest {
  schema: 1;
  id: string;
  kind: "app" | "service" | "provider";
  version: string;
  build?: string[];
  start: string[];
  dependencies: Record<string, string>;
  capabilities: string[];
  permissions: string[];
  jobs?: string[];
  idempotent?: string[];
  frontend?: string;
  frontendMethods?: string[];
}
export function record(x: unknown): x is Record<string, unknown> {
  return !!x && typeof x === "object" && !Array.isArray(x);
}
const identifier = (s: unknown): s is string =>
  typeof s === "string" && /^[a-zA-Z][\w-]*(\.[a-zA-Z][\w-]*)*$/.test(s);
const names = (v: unknown) =>
  Array.isArray(v) && v.every(identifier) && new Set(v).size === v.length;
const command = (v: unknown) =>
  Array.isArray(v) &&
  v.length > 0 &&
  v.every((s) => typeof s === "string" && s.trim() && !s.includes("\0"));
const fields = new Set([
  "schema",
  "id",
  "kind",
  "version",
  "build",
  "start",
  "dependencies",
  "capabilities",
  "permissions",
  "jobs",
  "idempotent",
  "frontend",
  "frontendMethods",
]);
export function parseManifest(json: string): Manifest {
  const m: unknown = JSON.parse(json);
  if (
    !record(m) ||
    Object.keys(m).some((k) => !fields.has(k)) ||
    m.schema !== 1 ||
    !identifier(m.id) ||
    (m.kind !== "app" && m.kind !== "service" && m.kind !== "provider") ||
    typeof m.version !== "string" ||
    !valid(m.version) ||
    !command(m.start) ||
    ("build" in m && !command(m.build)) ||
    !names(m.permissions) ||
    !names(m.capabilities) ||
    ("jobs" in m &&
      (!names(m.jobs) ||
        !(m.jobs as string[]).every((k) =>
          (m.capabilities as string[]).includes(k),
        ))) ||
    ("idempotent" in m &&
      (!names(m.idempotent) ||
        !(m.idempotent as string[]).every((k) =>
          (m.capabilities as string[]).includes(k),
        ))) ||
    !record(m.dependencies) ||
    !Object.entries(m.dependencies).every(
      ([k, v]) =>
        identifier(k) && typeof v === "string" && v.trim() && validRange(v),
    ) ||
    ("frontendMethods" in m &&
      (!m.frontend ||
        !names(m.frontendMethods) ||
        !(m.frontendMethods as string[]).every(
          (k) =>
            (m.capabilities as string[]).includes(k) &&
            k.startsWith(m.id + "."),
        ))) ||
    ("frontend" in m &&
      (m.kind !== "app" ||
        typeof m.frontend !== "string" ||
        !m.frontend.split("/").every((p) => /^[\w-][\w.-]*$/.test(p))))
  )
    throw new Error("Invalid component manifest");
  return m as unknown as Manifest;
}
