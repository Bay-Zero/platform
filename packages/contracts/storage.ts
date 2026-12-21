export type Value = string | number | boolean | null;
export type Column =
  "text" | "integer" | "double" | "boolean" | "timestamp" | "bytes" | "json";
export interface Schema {
  installation?: string;
  indexes?: { columns: string[]; unique?: boolean }[];
  foreignKeys?: { column: string; table: string }[];
  name: string;
  version: number;
  scope: "user" | "shared" | "instance";
  columns: Record<string, { type: Column; nullable?: boolean }>;
}
export type Filter =
  | { column: string; op: "=" | "!=" | "<" | ">" | ">=" | "<="; value: Value }
  | { op: "and" | "or"; terms: Filter[] };
export type Row = Record<string, Value>;
export interface Query {
  table: string;
  action: "select" | "insert" | "update" | "delete";
  values?: Row;
  where?: Filter;
  columns?: string[];
  join?: { table: string; left: string; right: string; kind: "inner" | "left" };
  limit?: number;
  offset?: number;
}
export interface Authorized {
  query: Query;
  scopes: Record<string, string[]>;
}
export type Command =
  | { op: "snapshot"; table: string; offset: number; limit: number }
  | { op: "restoreSchema"; schema: Schema }
  | { op: "limits"; owner: string; total: number; perUser: number }
  | { op: "usage"; owner: string; subject: string }
  | { op: "migrate"; schema: Schema }
  | { op: "query"; plan: Authorized; handle?: string }
  | { op: "begin"; handle: string; idleMs: number; totalMs: number }
  | { op: "commit" | "rollback"; handle: string };
export type Reply =
  | { ok: true; rows: Row[] }
  | {
      ok: false;
      reason: "quota" | "conflict" | "expired" | "invalid" | "capacity";
    };
export const execute = "bay.database.v1.execute";
export type DatabaseApi = {
  [execute]: { input: { command: Command }; output: Reply };
};
export type StorageApi = {
  "bay.storage.v1.migrate": {
    input: { schema: Omit<Schema, "installation"> };
    output: null;
  };
  "bay.storage.v1.begin": { input: Record<string, never>; output: string };
  "bay.storage.v1.query": {
    input: { query: Query; handle?: string };
    output: Row[];
  };
  "bay.storage.v1.commit": { input: { handle: string }; output: null };
  "bay.storage.v1.rollback": { input: { handle: string }; output: null };
};
