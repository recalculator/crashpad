/**
 * Whether Prisma-generated SQL uses a given table's column, for scoring targeted breaks in
 * evaluations. The release evaluation's matcher only recognized "schema"."table"."column" and
 * misread three crawlseo calls (an unqualified INSERT column list, two subquery aliases).
 * Recognized here, all case-sensitive on quoted identifiers as Prisma writes them:
 *  - "schema"."table"."column" and "table"."column";
 *  - an alias of the table: "schema"."table" AS "t0" … "t0"."column";
 *  - an INSERT INTO the table listing "column";
 *  - an UPDATE of the table assigning "column" (SET "column" = …).
 */
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function usesColumn(sql: string, table: string, column: string): boolean {
  const t = esc(table);
  const c = esc(column);
  // "schema"."table"."column" / "table"."column" (not when "table" is itself the column of another qualifier).
  if (new RegExp(`(^|[^."])"(?:[^"]+)"\\."${t}"\\."${c}"`).test(sql) || new RegExp(`(^|[^."])"${t}"\\."${c}"`).test(sql)) return true;
  // Aliases of the table.
  for (const m of sql.matchAll(new RegExp(`(?:"[^"]+"\\.)?"${t}"\\s+AS\\s+"([^"]+)"`, "g"))) {
    if (new RegExp(`"${esc(m[1]!)}"\\."${c}"`).test(sql)) return true;
  }
  // INSERT INTO the table ("a","column",…).
  const ins = new RegExp(`INSERT INTO (?:"[^"]+"\\.)?"${t}"\\s*\\(([^)]*)\\)`).exec(sql);
  if (ins && new RegExp(`(^|,)\\s*"${c}"\\s*(,|$)`).test(ins[1]!)) return true;
  // UPDATE the table SET "column" = … (up to WHERE/RETURNING/FROM).
  const upd = new RegExp(`UPDATE (?:"[^"]+"\\.)?"${t}"\\s+SET\\s+([\\s\\S]*?)(?:\\sWHERE\\s|\\sRETURNING\\s|\\sFROM\\s|$)`).exec(sql);
  if (upd && new RegExp(`(^|,)\\s*"${c}"\\s*=`).test(upd[1]!)) return true;
  return false;
}

export function insertsInto(sql: string, table: string): boolean {
  return new RegExp(`INSERT INTO (?:"[^"]+"\\.)?"${esc(table)}"(\\s|\\()`).test(sql);
}
