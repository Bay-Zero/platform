import type { Schema } from "@bay-zero/contracts";
export const quotaDDL = [
  "CREATE TABLE IF NOT EXISTS _limits (owner TEXT PRIMARY KEY, total BIGINT NOT NULL, per_user BIGINT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS _usage (owner TEXT NOT NULL, subject TEXT NOT NULL, used BIGINT NOT NULL CHECK(used>=0), PRIMARY KEY(owner,subject))",
];
export function quotaTriggers(s: Schema, pg: boolean) {
  const owner = s.installation;
  if (!owner) return [];
  if (!/^[a-zA-Z0-9_-]+$/.test(owner)) throw Error("invalid installation");
  const statements: string[] = [];
  function size(alias: string) {
    // Nullable additions cost zero until populated, preserving prior balances.
    return Object.entries(s.columns)
      .map(([field, { type }]) => {
        const ref = alias + '."' + field + '"';
        const bytes =
          type === "boolean"
            ? "1"
            : type === "double" || type === "timestamp" || type === "integer"
              ? "8"
              : pg
                ? "4+octet_length(" + ref + ")"
                : "4+length(CAST(" + ref + " AS BLOB))";
        return "(CASE WHEN " + ref + " IS NULL THEN 0 ELSE " + bytes + " END)";
      })
      .join("+");
  }
  for (const op of ["INSERT", "DELETE", "UPDATE"]) {
    const name = '"' + s.name + ".q" + op + '"',
      table = '"' + s.name + '"';
    const delta =
      op === "INSERT"
        ? size("NEW")
        : op === "DELETE"
          ? "-(" + size("OLD") + ")"
          : "(" + size("NEW") + ")-(" + size("OLD") + ")";
    const ref = op === "DELETE" ? "OLD" : "NEW";
    const balances = [["''", "total"]];
    if (s.scope === "user") balances.push([ref + ".scope", "per_user"]);
    let body = "";
    for (const [subject, limit] of balances) {
      body +=
        "INSERT INTO _usage(owner,subject,used) VALUES ('" +
        owner +
        "'," +
        subject +
        ",0) ON CONFLICT(owner,subject) DO NOTHING; ";
      const where = "owner='" + owner + "' AND subject=" + subject;
      body +=
        "UPDATE _usage SET used=used+(" + delta + ") WHERE " + where + "; ";
      const over =
        "(" +
        delta +
        ")>0 AND EXISTS (SELECT 1 FROM _usage u JOIN _limits l ON l.owner=u.owner WHERE u.owner='" +
        owner +
        "' AND u.subject=" +
        subject +
        " AND u.used>l." +
        limit +
        ")";
      body += pg
        ? "IF " + over + " THEN RAISE EXCEPTION 'quota exceeded'; END IF; "
        : "SELECT RAISE(ABORT,'quota exceeded') WHERE " + over + "; ";
    }
    if (pg) {
      statements.push(
        "CREATE OR REPLACE FUNCTION " +
          name +
          "() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN " +
          body +
          " RETURN NULL; END $$",
      );
      statements.push(
        "CREATE OR REPLACE TRIGGER " +
          name +
          " AFTER " +
          op +
          " ON " +
          table +
          " FOR EACH ROW EXECUTE FUNCTION " +
          name +
          "()",
      );
    } else {
      statements.push("DROP TRIGGER IF EXISTS " + name);
      statements.push(
        "CREATE TRIGGER " +
          name +
          " AFTER " +
          op +
          " ON " +
          table +
          " BEGIN " +
          body +
          " END",
      );
    }
  }
  return statements;
}
