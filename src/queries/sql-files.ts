import { firstTokenOffset, lineCol, maxParamNumber, parseStatements, SqlParseError } from "../sql/parser.ts";
import { categorize } from "./extract.ts";
import type { DiscoveredQuery, ExcludedEntry, ParamSlot, UnsupportedQuery } from "./types.ts";

/**
 * Application queries kept in .sql files (outside migration directories, which the file
 * walk already skips). Each SELECT/INSERT/UPDATE/DELETE/MERGE statement is a query;
 * parameters use PostgreSQL's $1..$n. Files that are schema or seed scripts are excluded,
 * because they set the database up rather than query it.
 */

const SETUP_FILE = /(^|\/)(schema|structure|seed|seeds|init|bootstrap|setup|dump)[^/]*\.sql$/i;
const NAMED_PARAM = /(^|[^:]):[a-zA-Z_][a-zA-Z0-9_]*\b/;

export function extractSqlFile(path: string, text: string): { queries: DiscoveredQuery[]; unsupported: UnsupportedQuery[]; excluded: ExcludedEntry[] } {
  const queries: DiscoveredQuery[] = [];
  const unsupported: UnsupportedQuery[] = [];
  if (SETUP_FILE.test(path)) return { queries, unsupported, excluded: [{ path, reason: "a schema or seed script (sets the database up rather than querying it)" }] };
  let stmts;
  try {
    stmts = parseStatements(text);
  } catch (err) {
    // sqlc/pgtyped-style named parameters (`:id`, `sqlc.arg(id)`) aren't PostgreSQL syntax.
    const why = NAMED_PARAM.test(text) || /sqlc\.(arg|narg)\(/.test(text) ? "uses named parameters (for example :id or sqlc.arg), which aren't PostgreSQL syntax; only $1..$n parameters are supported" : `doesn't parse as PostgreSQL: ${(err as SqlParseError).message}`;
    return { queries, unsupported, excluded: [{ path, reason: why }] };
  }
  let ddl = 0;
  stmts.forEach((st, i) => {
    const body = text.slice(st.start, st.end);
    const at = lineCol(text, st.start + firstTokenOffset(body));
    const origin = { path, line: at.line, column: at.column };
    const category = categorize(st.kind, st.node);
    if (!category) {
      ddl++;
      return;
    }
    const n = maxParamNumber(st.node);
    const params: ParamSlot[] = Array.from({ length: n }, (_, k) => ({ kind: "runtime" as const, expr: `$${k + 1}` }));
    queries.push({ id: `sql-file:${path}:${at.line}:${at.column}#${i}`, via: "sql-file", origin, sql: body.trim(), params, category });
  });
  const excluded: ExcludedEntry[] = ddl && !queries.length ? [{ path, reason: `contains only schema or utility statements (${ddl}), not application queries` }] : [];
  return { queries, unsupported, excluded };
}
