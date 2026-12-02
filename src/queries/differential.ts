import Cursor from "pg-cursor";
import { pgErrorName } from "../db/errors.ts";
import { quoteIdent, toDbError, type Column, type DbError, type PgSession, type Row } from "../db/postgres.ts";
import { valueFor } from "../data/generate.ts";
import { parseStatements, walk, type Node } from "../sql/parser.ts";
import type { DiscoveredQuery, ParamSlot, QueryDiscovery, SourceLoc, UnsupportedQuery } from "./types.ts";
import type { PrismaRunResult, PrismaSummary } from "../prisma/engine.ts";
import { prismaVersionProblem } from "../prisma/project.ts";

/**
 * Differential execution of discovered application queries.
 *
 * Question 1 (backward compatibility): does each query found at the BASELINE commit behave
 * the same on the baseline database and on the migrated (candidate) database, given the
 * same inputs? This is what breaks when a migration deploys before, or without, the
 * matching application change.
 * Question 2 (candidate queries): does each query that is new or changed in the CANDIDATE
 * commit run on the migrated database?
 *
 * Every execution is a single statement in a transaction that is always rolled back, with
 * a statement timeout and a row limit, so queries can't affect each other. Inputs are
 * chosen once and used on both databases. Reads run twice on the baseline to detect
 * values that differ between identical runs (now(), random(), generated ids), which are
 * then excluded from the comparison instead of being reported as differences.
 */

/**
 * same: compared on both databases with the same inputs, and behaved the same.
 * runs-on-migrated: a query new in the candidate ran on the migrated database; there is no
 *   baseline result, so nothing was compared.
 */
export type QueryStatus = "same" | "runs-on-migrated" | "regression" | "changed-result" | "could-not-run-at-baseline" | "inconclusive";

export interface ParamUsed {
  /** $n, 1-based. */
  n: number;
  /** The value passed (text), or null; "[redacted]" for sensitive-looking columns. */
  value: string | null;
  /** "default": a runtime value that isn't data (take, skip, a sort direction); Crashpad used a fixed value. */
  source: "literal" | "sampled-from-data" | "generated" | "null" | "default";
  /** What the value was chosen for, e.g. "users.id" or "integer parameter". */
  basis: string;
}

export interface SideRun {
  status: "ok" | "error" | "timeout" | "truncated" | "not-run";
  error?: { code: string | null; name: string; message: string };
  columns?: Column[];
  rowCount?: number;
  affectedRows?: number | null;
  durationMs?: number;
}

export interface QueryFinding {
  id: string;
  question: "baseline-query-on-migrated-schema" | "candidate-query-on-migrated-schema";
  via: DiscoveredQuery["via"];
  origin: SourceLoc;
  category: "read" | "write";
  sql: string;
  params: ParamUsed[];
  status: QueryStatus;
  message: string;
  baseline: SideRun;
  candidate: SideRun;
  /** Comparison notes: excluded volatile columns, ignored row order, etc. */
  notes: string[];
  diff?: { columns?: string[]; missingRows?: number; extraRows?: number; samples?: { missing: Row[]; extra: Row[] }; state?: string };
  compiledWith?: string;
  /** A write judged the same on its result only: what it stored wasn't compared, and why. */
  stateNotCompared?: string;
  /** The baseline failed because the generated client expects a column or table the baseline database (built from the baseline migrations) lacks. */
  baselineIncompatibility?: { kind: "missing-column" | "missing-table"; object: string };
}

export interface QueryCoverage {
  found: number;
  /** Queries Crashpad attempted to run (every finding, whatever its outcome). */
  tested: number;
  /** Baseline queries that ran on both databases and were compared. */
  compared: number;
  /** Of `compared`, those that behaved the same. */
  same: number;
  /** Of `same`, writes compared on their result only: what they stored wasn't compared. */
  resultOnly: number;
  /** Candidate-only queries that ran on the migrated database (nothing to compare). */
  runsOnMigrated: number;
  regressions: number;
  changed: number;
  couldNotRunAtBaseline: number;
  inconclusive: number;
  /** Found in source but not resolvable to a statement (dynamic SQL, ORM runtime, …). */
  unsupported: number;
  /** Candidate-only queries checked against the migrated schema. */
  candidateQueries: number;
  excludedFiles: number;
  stoppedEarly: string | null;
  clients: string[];
}

export interface QueryReport {
  coverage: QueryCoverage;
  /** Prisma model calls: version, schema, how many ran, how inputs were chosen. */
  prisma?: PrismaSummary;
  /** The project uses Prisma but no model call ran: why, so it isn't mistaken for full coverage. */
  prismaNotice?: string;
  findings: QueryFinding[];
  unsupported: UnsupportedQuery[];
  excluded: QueryDiscovery["excluded"];
  /** What this method cannot establish, always shown with the results. */
  limits: string[];
}

export const METHOD_LIMITS = [
  "Results come from synthetic data and synthetic inputs; a passing query is evidence for those inputs, not for every production value.",
  "Only queries Crashpad could resolve statically were run. Queries it found but couldn't resolve, such as SQL built at runtime, are listed as not tested; queries made through a client Crashpad doesn't recognize aren't found at all, so they appear in no count.",
  "Builder queries were compiled with Crashpad's bundled kysely and drizzle-orm, and tested only when the project uses the same release line; each query shows the versions found.",
  "Performance, query plans and production data volumes are not evaluated.",
];

/** Shown only when Prisma model calls ran. */
export const PRISMA_LIMIT = "Prisma model calls were run through Prisma Client generated at the project's exact Prisma version, from the baseline schema (calls new in the commit: from the candidate schema). Their runtime arguments were chosen by Crashpad: values sampled from the synthetic data, generated values, and fixed defaults for take/skip/sort; each finding lists them. Calls inside an interactive $transaction callback were run on their own.";

const SENSITIVE = /pass(word)?|secret|token|api[_-]?key|ssn|card|cvv|salt|hash/i;

export interface DiffOptions {
  maxRows: number;
  statementTimeoutMs: number;
  deadline: number;
  sampleLimit: number;
}

// ------------------------------------------------------------ inputs

interface Target {
  table: string | null;
  column: string | null;
  kind: "compare" | "insert" | "set" | "limit";
}

/** For each $n, which column it is compared with, inserted into, or assigned to. */
export function paramTargets(sql: string): Map<number, Target> {
  const out = new Map<number, Target>();
  let st;
  try {
    st = parseStatements(sql)[0];
  } catch {
    return out;
  }
  if (!st) return out;
  const aliases = new Map<string, string>();
  // INSERT/UPDATE/DELETE keep their target as a bare RangeVar (not wrapped in a tag).
  const target = st.node.relation;
  if (target?.relname) {
    const full = target.schemaname ? `${target.schemaname}.${target.relname}` : target.relname;
    aliases.set(target.alias?.aliasname ?? target.relname, full);
    aliases.set(target.relname, full);
  }
  walk(st.node, (tag, v) => {
    if (tag === "RangeVar") {
      const name = v.relname as string;
      const full = v.schemaname ? `${v.schemaname}.${name}` : name;
      aliases.set(v.alias?.aliasname ?? name, full);
      aliases.set(name, full);
    }
  });
  const onlyTable = new Set(aliases.values()).size === 1 ? [...aliases.values()][0]! : null;
  const colOf = (n: Node | undefined): { table: string | null; column: string } | null => {
    const fields = n?.ColumnRef?.fields ?? n?.TypeCast?.arg?.ColumnRef?.fields;
    if (!fields) return null;
    const names = fields.map((f: Node) => f.String?.sval).filter(Boolean);
    if (!names.length) return null;
    const column = names[names.length - 1];
    const table = names.length > 1 ? aliases.get(names[names.length - 2]) ?? names[names.length - 2] : onlyTable;
    return { table, column };
  };
  const paramOf = (n: Node | undefined): number | null => n?.ParamRef?.number ?? n?.TypeCast?.arg?.ParamRef?.number ?? null;
  walk(st.node, (tag, v) => {
    if (tag === "A_Expr") {
      const lp = paramOf(v.lexpr);
      const rp = paramOf(v.rexpr);
      const lc = colOf(v.lexpr);
      const rc = colOf(v.rexpr);
      if (rp && lc && !out.has(rp)) out.set(rp, { ...lc, kind: "compare" });
      if (lp && rc && !out.has(lp)) out.set(lp, { ...rc, kind: "compare" });
      // col IN ($1, $2) / col = ANY($1)
      for (const item of (v.rexpr?.List?.items ?? []) as Node[]) {
        const p = paramOf(item);
        if (p && lc && !out.has(p)) out.set(p, { ...lc, kind: "compare" });
      }
    }
    if (tag === "ResTarget" && v.val && v.name && st!.kind === "UpdateStmt") {
      const p = paramOf(v.val);
      if (p && !out.has(p)) out.set(p, { table: onlyTable ?? (st!.node.relation?.relname ?? null), column: v.name, kind: "set" });
    }
  });
  if (st.kind === "InsertStmt") {
    const table = st.node.relation?.relname as string;
    const cols = ((st.node.cols ?? []) as Node[]).map((c) => c.ResTarget?.name as string);
    const values = st.node.selectStmt?.SelectStmt?.valuesLists ?? [];
    for (const list of values as Node[]) {
      ((list.List?.items ?? []) as Node[]).forEach((item, i) => {
        const p = paramOf(item);
        if (p && cols[i] && !out.has(p)) out.set(p, { table, column: cols[i]!, kind: "insert" });
      });
    }
  }
  for (const key of ["limitCount", "limitOffset"]) {
    const p = paramOf(st.node[key]);
    if (p) out.set(p, { table: null, column: key === "limitCount" ? "LIMIT" : "OFFSET", kind: "limit" });
  }
  return out;
}

/** Choose one input per parameter, from the baseline database, before either side runs. */
export async function chooseParams(base: PgSession, q: DiscoveredQuery): Promise<{ values: (string | null)[]; used: ParamUsed[]; error?: DbError }> {
  const c = base.client;
  const targets = paramTargets(q.sql);
  let types: string[] = [];
  if (q.params.some((p) => p.kind === "runtime")) {
    // PostgreSQL's own inference of each parameter's type.
    const name = `crashpad_p_${Math.random().toString(36).slice(2, 10)}`;
    try {
      await c.query(`PREPARE ${name} AS ${q.sql}`);
      const r = await c.query("SELECT parameter_types::text[] AS t FROM pg_prepared_statements WHERE name = $1", [name]);
      const raw = r.rows[0]?.t as string | string[] | undefined;
      types = Array.isArray(raw) ? raw : String(raw ?? "{}").replace(/^\{|\}$/g, "").split(",").filter(Boolean).map((x) => x.replace(/^"|"$/g, ""));
      await c.query(`DEALLOCATE ${name}`);
    } catch (err) {
      await c.query(`DEALLOCATE ${name}`).catch(() => {});
      return { values: [], used: [], error: toDbError(err) };
    }
  }
  const values: (string | null)[] = [];
  const used: ParamUsed[] = [];
  for (let i = 0; i < q.params.length; i++) {
    const slot: ParamSlot = q.params[i]!;
    const n = i + 1;
    const t = targets.get(n);
    const sensitive = !!t?.column && SENSITIVE.test(t.column);
    if (slot.kind === "literal") {
      const v = slot.value === null ? null : String(slot.value);
      values.push(v);
      used.push({ n, value: sensitive && v !== null ? "[redacted]" : v, source: slot.value === null ? "null" : "literal", basis: `written in the source` });
      continue;
    }
    let v: string | null = null;
    let source: ParamUsed["source"] = "null";
    let basis = `${types[i] ?? "unknown"} parameter (${slot.expr})`;
    if (t?.kind === "limit") {
      v = t.column === "LIMIT" ? "10" : "0";
      source = "generated";
      basis = t.column ?? "LIMIT";
    } else if (t?.table && t.column && t.kind !== "insert") {
      // An existing value, so lookups find rows and comparisons are meaningful.
      try {
        const r = await c.query({ text: `SELECT ${quoteIdent(t.column)}::text FROM ${t.table.split(".").map(quoteIdent).join(".")} WHERE ${quoteIdent(t.column)} IS NOT NULL ORDER BY 1 LIMIT 1`, rowMode: "array" });
        if (r.rows.length) {
          v = String((r.rows[0] as unknown[])[0]);
          source = "sampled-from-data";
          basis = `${t.table}.${t.column}`;
        }
      } catch {
        /* fall back to a generated value */
      }
    }
    if (source === "null" && t?.table && t.column && (t.kind === "insert" || t.kind === "set")) {
      // A foreign-key column: use a value that exists in the referenced table.
      try {
        const fk = await c.query(`SELECT quote_ident(nf.nspname) || '.' || quote_ident(cf.relname) AS parent, quote_ident(af.attname) AS col
            FROM pg_constraint k
            JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = k.conkey[1]
            JOIN pg_class cf ON cf.oid = k.confrelid JOIN pg_namespace nf ON nf.oid = cf.relnamespace
            JOIN pg_attribute af ON af.attrelid = k.confrelid AND af.attnum = k.confkey[1]
           WHERE k.contype = 'f' AND k.conrelid = to_regclass($1) AND a.attname = $2 AND array_length(k.conkey, 1) = 1 LIMIT 1`, [t.table, t.column]);
        const ref = fk.rows[0] as { parent: string; col: string } | undefined;
        if (ref) {
          const r = await c.query({ text: `SELECT ${ref.col}::text FROM ${ref.parent} WHERE ${ref.col} IS NOT NULL ORDER BY 1 LIMIT 1`, rowMode: "array" });
          if (r.rows.length) {
            v = String((r.rows[0] as unknown[])[0]);
            source = "sampled-from-data";
            basis = `${t.table}.${t.column} references ${ref.parent.replace(/"/g, "")}.${ref.col.replace(/"/g, "")}`;
          }
        }
      } catch {
        /* fall back to a generated value */
      }
    }
    if (source === "null" && types[i]) {
      const base = types[i]!.replace(/\[\]$/, "").replace(/\(.*\)$/, "");
      const pgName: Record<string, string> = { integer: "int4", bigint: "int8", smallint: "int2", "character varying": "varchar", character: "bpchar", "double precision": "float8", real: "float4", boolean: "bool", "timestamp without time zone": "timestamp", "timestamp with time zone": "timestamptz", "time without time zone": "time" };
      const typ = pgName[base] ?? base;
      const gen = valueFor({ name: t?.column ?? `p${n}`, type: types[i]!, base: typ, category: types[i]!.endsWith("[]") ? "A" : "", typtype: "b", typid: 0, typmod: -1, notnull: true, hasDefault: false, defaultExpr: null, identity: "", generated: "", elem: types[i]!.endsWith("[]") ? typ : null, enumLabels: null }, 40 + n, "alternate", `${q.id}:${n}`, true);
      if (gen !== undefined) {
        v = gen;
        source = "generated";
        basis = `${types[i]} ${t?.kind === "insert" ? `for ${t.table}.${t.column}` : "parameter"}`;
      }
    }
    values.push(v);
    used.push({ n, value: (sensitive || (t?.column && SENSITIVE.test(t.column))) && v !== null ? "[redacted]" : v, source, basis });
  }
  return { values, used };
}

// ------------------------------------------------------------ execution

interface Exec {
  run: SideRun;
  rows: Row[];
  /** Write queries: target table contents (as JSON rows) before rollback. */
  state: string[] | null;
  /** Why the stored state wasn't captured, when it wasn't. */
  stateSkipped?: string;
}

function writeTarget(sql: string): string | null {
  try {
    const st = parseStatements(sql)[0];
    const rel = st?.node.relation;
    if (!rel?.relname) return null;
    return rel.schemaname ? `${quoteIdent(rel.schemaname)}.${quoteIdent(rel.relname)}` : quoteIdent(rel.relname);
  } catch {
    return null;
  }
}

async function exec(s: PgSession, q: DiscoveredQuery, values: (string | null)[], o: DiffOptions): Promise<Exec> {
  const c = s.client;
  const remaining = o.deadline - Date.now();
  if (remaining <= 0) return { run: { status: "not-run" }, rows: [], state: null };
  const started = Date.now();
  try {
    await c.query(q.category === "read" ? "BEGIN READ ONLY" : "BEGIN");
    await c.query(`SET LOCAL statement_timeout = ${Math.max(1, Math.floor(Math.min(o.statementTimeoutMs, remaining)))}`);
    let fields: Array<{ name: string; dataTypeID: number; dataTypeModifier: number }> = [];
    let rows: Row[] = [];
    let affected: number | null = null;
    let truncated = false;
    if (q.category === "read") {
      const cursor = c.query(new Cursor(q.sql, values, { rowMode: "array", types: { getTypeParser: () => (v: string) => v } as any }));
      const r = await new Promise<{ rows: unknown[][]; fields: any[] }>((resolve, reject) => cursor.read(o.maxRows + 1, (err, rr, res) => (err ? reject(err) : resolve({ rows: rr as unknown[][], fields: res.fields }))));
      await new Promise<void>((resolve) => cursor.close(() => resolve()));
      truncated = r.rows.length > o.maxRows;
      rows = (truncated ? r.rows.slice(0, o.maxRows) : r.rows) as Row[];
      fields = r.fields ?? [];
    } else {
      const r = await c.query({ text: q.sql, values, rowMode: "array", types: { getTypeParser: () => (v: string) => v } as any });
      await c.query("SET CONSTRAINTS ALL IMMEDIATE");
      rows = r.rows as Row[];
      fields = r.fields ?? [];
      affected = r.rowCount;
    }
    let state: string[] | null = null;
    let stateSkipped: string | undefined;
    const target = q.category === "write" ? writeTarget(q.sql) : null;
    if (target) {
      // Only a complete copy is comparable: a LIMIT without a total order would pick
      // different rows on the two databases (a rewritten table has a different layout).
      const sr = await c.query({ text: `SELECT row_to_json(t)::text FROM ${target} t LIMIT ${o.maxRows + 1}`, rowMode: "array" });
      if (sr.rows.length > o.maxRows) stateSkipped = `the table holds more than ${o.maxRows} rows`;
      else state = sr.rows.map((x: unknown[]) => String(x[0])).sort();
    }
    const columns: Column[] = [];
    for (const f of fields) {
      const t = await c.query("SELECT format_type($1::oid, $2::int) AS t", [f.dataTypeID, f.dataTypeModifier]);
      columns.push({ name: f.name, type: String(t.rows[0].t) });
    }
    return { run: { status: truncated ? "truncated" : "ok", columns, rowCount: rows.length, ...(affected !== null ? { affectedRows: affected } : {}), durationMs: Date.now() - started }, rows, state, ...(stateSkipped ? { stateSkipped } : {}) };
  } catch (err) {
    const e = toDbError(err);
    return { run: { status: e.timeout ? "timeout" : "error", error: { code: e.code, name: pgErrorName(e.code), message: e.message }, durationMs: Date.now() - started }, rows: [], state: null };
  } finally {
    await c.query("ROLLBACK").catch(() => {});
  }
}

function hasOrderBy(sql: string): boolean {
  try {
    const st = parseStatements(sql)[0];
    return !!st?.node.sortClause?.length;
  } catch {
    return false;
  }
}

/** Columns whose values differ between two identical runs. */
function volatileColumns(a: Exec, b: Exec): Set<string> {
  const out = new Set<string>();
  const cols = a.run.columns ?? [];
  cols.forEach((c, i) => {
    const va = a.rows.map((r) => r[i] ?? null).map(String).sort();
    const vb = b.rows.map((r) => r[i] ?? null).map(String).sort();
    if (va.length !== vb.length || va.some((v, k) => v !== vb[k])) out.add(c.name);
  });
  return out;
}

function project(e: Exec, keep: string[]): string[] {
  const idx = keep.map((k) => (e.run.columns ?? []).findIndex((c) => c.name === k));
  return e.rows.map((r) => JSON.stringify(idx.map((i) => (i < 0 ? null : r[i] ?? null))));
}

function multisetDiff(a: string[], b: string[]): { missing: string[]; extra: string[] } {
  const counts = new Map<string, number>();
  for (const x of a) counts.set(x, (counts.get(x) ?? 0) + 1);
  const extra: string[] = [];
  for (const x of b) {
    const n = counts.get(x) ?? 0;
    if (n > 0) counts.set(x, n - 1);
    else extra.push(x);
  }
  const missing: string[] = [];
  for (const [x, n] of counts) for (let i = 0; i < n; i++) missing.push(x);
  return { missing, extra };
}

function errText(r: SideRun): string {
  return r.error ? `${r.error.name}${r.error.code ? ` (${r.error.code})` : ""}: ${r.error.message}` : r.status;
}

/** Run one query on both databases and decide how it behaved. */
export async function compareQuery(base: PgSession, cand: PgSession, q: DiscoveredQuery, o: DiffOptions, question: QueryFinding["question"]): Promise<QueryFinding> {
  const head = { id: q.id, question, via: q.via, origin: q.origin, category: q.category, sql: q.sql, ...(q.compiledWith ? { compiledWith: q.compiledWith } : {}) };
  const notes: string[] = [];
  const p = await chooseParams(base, q);
  if (p.error) {
    const run: SideRun = { status: "error", error: { code: p.error.code, name: pgErrorName(p.error.code), message: p.error.message } };
    if (question === "candidate-query-on-migrated-schema") {
      // New code against the old schema failing is expected when it needs the migration; check the migrated schema alone.
      return compareCandidateOnly(cand, q, o, head, notes);
    }
    return { ...head, params: [], status: "could-not-run-at-baseline", message: `Doesn't run on the baseline schema: ${errText(run)}`, baseline: run, candidate: { status: "not-run" }, notes };
  }
  if (question === "candidate-query-on-migrated-schema") return compareCandidateOnly(cand, q, o, head, notes, p);
  const b1 = await exec(base, q, p.values, o);
  const params = p.used;
  if (b1.run.status === "not-run") return { ...head, params, status: "inconclusive", message: "Not run: the total time limit was reached", baseline: b1.run, candidate: { status: "not-run" }, notes };
  if (b1.run.status !== "ok") {
    const why = b1.run.status === "timeout" ? "exceeded the statement time limit" : b1.run.status === "truncated" ? `returned more than ${o.maxRows} rows, so results weren't compared` : errText(b1.run);
    return { ...head, params, status: b1.run.status === "error" ? "could-not-run-at-baseline" : "inconclusive", message: b1.run.status === "error" ? `Fails on the baseline database with these inputs: ${why}` : `Baseline ${why}`, baseline: b1.run, candidate: { status: "not-run" }, notes };
  }
  const c1 = await exec(cand, q, p.values, o);
  if (c1.run.status === "error") return { ...head, params, status: "regression", message: `Works on the baseline schema, fails after the migration: ${errText(c1.run)}`, baseline: b1.run, candidate: c1.run, notes };
  if (c1.run.status !== "ok") return { ...head, params, status: "inconclusive", message: c1.run.status === "timeout" ? "The migrated database exceeded the statement time limit" : c1.run.status === "truncated" ? `The migrated database returned more than ${o.maxRows} rows` : "Not run: the total time limit was reached", baseline: b1.run, candidate: c1.run, notes };
  // Values that change between identical baseline runs aren't compared.
  const b2 = await exec(base, q, p.values, o);
  // Without a repeat run, values that differ between runs can't be told apart from real differences.
  if (b2.run.status !== "ok") return { ...head, params, status: "inconclusive", message: `The repeat baseline run, used to find values that differ between identical runs, didn't complete: ${b2.run.status === "not-run" ? "the total time limit was reached" : errText(b2.run)}`, baseline: b1.run, candidate: c1.run, notes };
  const volatile = volatileColumns(b1, b2);
  if (volatile.size) notes.push(`values of ${[...volatile].join(", ")} differ between identical runs (for example now(), random() or generated ids), so they weren't compared`);
  // Columns: names and types.
  const bc = b1.run.columns ?? [];
  const cc = c1.run.columns ?? [];
  const colChanges: string[] = [];
  const max = Math.max(bc.length, cc.length);
  for (let i = 0; i < max; i++) {
    const x = bc[i];
    const y = cc[i];
    if (x && !y) colChanges.push(`column ${x.name} (${x.type}) is gone`);
    else if (!x && y) colChanges.push(`new column ${y.name} (${y.type})`);
    else if (x && y && x.name !== y.name) colChanges.push(`column ${i + 1} is now ${y.name} (was ${x.name})`);
    else if (x && y && x.type !== y.type) colChanges.push(`${x.name} changed type from ${x.type} to ${y.type}`);
  }
  if (colChanges.length) return { ...head, params, status: "changed-result", message: `Result columns changed: ${colChanges.join("; ")}`, baseline: b1.run, candidate: c1.run, notes, diff: { columns: colChanges } };
  if (q.category === "write" && b1.run.affectedRows !== c1.run.affectedRows) {
    return { ...head, params, status: "changed-result", message: `Affected ${c1.run.affectedRows} row(s) after the migration; ${b1.run.affectedRows} before`, baseline: b1.run, candidate: c1.run, notes };
  }
  const keep = bc.map((c) => c.name).filter((n) => !volatile.has(n));
  const d = multisetDiff(project(b1, keep), project(c1, keep));
  if (d.missing.length || d.extra.length) {
    const samples = { missing: d.missing.slice(0, o.sampleLimit).map((x) => JSON.parse(x) as Row), extra: d.extra.slice(0, o.sampleLimit).map((x) => JSON.parse(x) as Row) };
    return { ...head, params, status: "changed-result", message: `Result rows changed: ${d.missing.length} baseline row(s) missing, ${d.extra.length} new row(s)`, baseline: b1.run, candidate: c1.run, notes, diff: { missingRows: d.missing.length, extraRows: d.extra.length, ...(o.sampleLimit ? { samples } : {}) } };
  }
  if (hasOrderBy(q.sql) && project(b1, keep).join("\n") !== project(c1, keep).join("\n")) notes.push("the same rows came back in a different order; ORDER BY may leave ties, so this isn't counted as a difference");
  // Writes: what the statement left in its table (common columns, volatile values excluded).
  if (q.category === "write" && b1.state && c1.state) {
    // Stored values that differ between two identical baseline runs (defaults such as now()).
    const volatileState = new Set(volatile);
    if (b2.state) {
      const r1 = b1.state.map((x) => JSON.parse(x) as Record<string, unknown>);
      const r2 = b2.state.map((x) => JSON.parse(x) as Record<string, unknown>);
      const keys = new Set([...r1, ...r2].flatMap((r) => Object.keys(r)));
      for (const k of keys) {
        const a1 = r1.map((r) => JSON.stringify(r[k] ?? null)).sort();
        const a2 = r2.map((r) => JSON.stringify(r[k] ?? null)).sort();
        if (a1.length !== a2.length || a1.some((v, i) => v !== a2[i])) volatileState.add(k);
      }
    }
    const extraVolatile = [...volatileState].filter((k) => !volatile.has(k));
    if (extraVolatile.length) notes.push(`stored values of ${extraVolatile.join(", ")} differ between identical runs, so they weren't compared`);
    const bs = stateRows(b1.state, volatileState);
    const cs = stateRows(c1.state, volatileState);
    const common = [...bs.keys].filter((k) => cs.keys.has(k));
    const proj = (rows: Record<string, unknown>[]) => rows.map((r) => JSON.stringify(common.map((k) => r[k] ?? null))).sort();
    const bOnly = [...bs.keys].filter((k) => !cs.keys.has(k));
    const sd = multisetDiff(proj(bs.rows), proj(cs.rows));
    if (sd.missing.length || sd.extra.length) {
      return { ...head, params, status: "changed-result", message: `The table holds different data after the statement: ${sd.missing.length} row(s) differ from the baseline (compared on ${common.length} shared column(s))`, baseline: b1.run, candidate: c1.run, notes, diff: { state: `${sd.missing.length} baseline row(s) not matched, ${sd.extra.length} new row(s)` } };
    }
    if (bOnly.length) notes.push(`the table no longer has ${bOnly.join(", ")} after the migration; stored state was compared on the remaining columns`);
  } else if (q.category === "write") {
    const why = b1.stateSkipped ?? c1.stateSkipped ?? "the written table couldn't be identified";
    notes.push(`what the statement left in its table wasn't compared: ${why}; only the result and affected rows were`);
    return { ...head, params, status: "same", message: "Same result before and after the migration (stored data not compared)", baseline: b1.run, candidate: c1.run, notes, stateNotCompared: why };
  }
  return { ...head, params, status: "same", message: "Same result before and after the migration", baseline: b1.run, candidate: c1.run, notes };
}

function stateRows(state: string[], volatile: Set<string>): { keys: Set<string>; rows: Record<string, unknown>[] } {
  const rows = state.map((s) => JSON.parse(s) as Record<string, unknown>);
  const keys = new Set<string>();
  for (const r of rows) for (const k of Object.keys(r)) if (!volatile.has(k)) keys.add(k);
  return { keys, rows };
}

async function compareCandidateOnly(cand: PgSession, q: DiscoveredQuery, o: DiffOptions, head: Omit<QueryFinding, "params" | "status" | "message" | "baseline" | "candidate" | "notes">, notes: string[], chosen?: { values: (string | null)[]; used: ParamUsed[] }): Promise<QueryFinding> {
  const p: { values: (string | null)[]; used: ParamUsed[]; error?: DbError } = chosen ?? (await chooseParams(cand, q));
  if (p.error) {
    const run: SideRun = { status: "error", error: { code: p.error.code, name: pgErrorName(p.error.code), message: p.error.message } };
    return { ...head, params: [], status: "regression", message: `New or changed query doesn't run on the migrated schema: ${errText(run)}`, baseline: { status: "not-run" }, candidate: run, notes };
  }
  const c1 = await exec(cand, q, p.values, o);
  // Integrity and data errors depend on the chosen inputs; with no baseline run they aren't evidence about the schema.
  const code = c1.run.error?.code ?? "";
  if (c1.run.status === "error" && (code.startsWith("23") || code.startsWith("22"))) return { ...head, params: p.used, status: "inconclusive", message: `New or changed query fails with the inputs Crashpad chose: ${errText(c1.run)}. This is a data or constraint failure for these synthetic inputs, not evidence that it can't run on the migrated schema`, baseline: { status: "not-run" }, candidate: c1.run, notes };
  if (c1.run.status === "error") return { ...head, params: p.used, status: "regression", message: `New or changed query fails on the migrated database: ${errText(c1.run)}`, baseline: { status: "not-run" }, candidate: c1.run, notes };
  if (c1.run.status !== "ok") return { ...head, params: p.used, status: "inconclusive", message: `New or changed query: ${c1.run.status === "timeout" ? "exceeded the statement time limit" : c1.run.status === "truncated" ? `returned more than ${o.maxRows} rows` : "not run (time limit)"}`, baseline: { status: "not-run" }, candidate: c1.run, notes };
  return { ...head, params: p.used, status: "runs-on-migrated", message: "New or changed query runs on the migrated database", baseline: { status: "not-run" }, candidate: c1.run, notes: [...notes, "a query that is new or changed in this commit has no baseline result to compare; only whether it runs was checked"] };
}

/** Run every discovered query and summarize coverage honestly. */
export async function runQueries(base: PgSession, cand: PgSession, d: { base: QueryDiscovery; candidate: QueryDiscovery }, o: DiffOptions, migrationFailed: boolean): Promise<QueryReport> {
  const findings: QueryFinding[] = [];
  const baseSql = new Set(d.base.queries.map((q) => q.sql));
  const candOnly = d.candidate.queries.filter((q) => !baseSql.has(q.sql));
  if (!migrationFailed) {
    for (const q of d.base.queries) findings.push(await compareQuery(base, cand, q, o, "baseline-query-on-migrated-schema"));
    for (const q of candOnly) findings.push(await compareQuery(base, cand, q, o, "candidate-query-on-migrated-schema"));
  }
  const unsupported = [...d.base.unsupported, ...d.candidate.unsupported.filter((u) => !d.base.unsupported.some((b) => b.construct === u.construct && b.origin.path === u.origin.path))];
  const baseKeys = new Set((d.base.prismaCalls ?? []).map((c) => c.key));
  const prismaFound = (d.base.prismaCalls ?? []).length + (d.candidate.prismaCalls ?? []).filter((c) => !baseKeys.has(c.key)).length;
  return {
    coverage: coverageOf(findings, unsupported, d.base.queries.length + candOnly.length + prismaFound + unsupported.length, candOnly.length, d),
    findings,
    unsupported,
    excluded: d.candidate.excluded,
    limits: migrationFailed ? ["A candidate migration failed, so no query was run against the migrated database.", ...METHOD_LIMITS] : METHOD_LIMITS,
  };
}

/** Add the Prisma model-call results to a report and recount coverage. */
export function withPrisma(r: QueryReport, p: PrismaRunResult, d: { base: QueryDiscovery; candidate: QueryDiscovery }): QueryReport {
  const findings = [...r.findings, ...p.findings];
  const unsupported = [...r.unsupported, ...p.unsupported];
  const prismaCandOnly = p.findings.filter((f) => f.question === "candidate-query-on-migrated-schema").length;
  return { ...r, findings, unsupported, prisma: p.summary, limits: p.findings.length ? [...r.limits, PRISMA_LIMIT] : r.limits, coverage: coverageOf(findings, unsupported, r.coverage.found, r.coverage.candidateQueries + prismaCandOnly, d) };
}

function coverageOf(findings: QueryFinding[], unsupported: UnsupportedQuery[], found: number, candidateQueries: number, d: { base: QueryDiscovery; candidate: QueryDiscovery }): QueryCoverage {
  const count = (s: QueryStatus) => findings.filter((f) => f.status === s).length;
  // Prisma calls that reached the runner but couldn't run are both found (as calls) and unsupported.
  return {
      found,
      tested: findings.length,
      compared: findings.filter((f) => f.question === "baseline-query-on-migrated-schema" && (f.status === "same" || f.status === "regression" || f.status === "changed-result")).length,
      same: count("same"),
      resultOnly: findings.filter((f) => f.status === "same" && f.stateNotCompared).length,
      runsOnMigrated: count("runs-on-migrated"),
      regressions: count("regression"),
      changed: count("changed-result"),
      couldNotRunAtBaseline: count("could-not-run-at-baseline"),
      inconclusive: count("inconclusive"),
      unsupported: unsupported.length,
      candidateQueries,
      excludedFiles: d.candidate.excluded.length,
      stoppedEarly: d.candidate.stoppedEarly ?? d.base.stoppedEarly,
      clients: [...new Set([...d.base.clients, ...d.candidate.clients])],
  };
}

/**
 * For a project that depends on Prisma when no model call reached Prisma's engine: an
 * unsupported version, or no model call recognized at all. Without this, a report on such a
 * project would describe its few raw queries as if they were the application's queries.
 */
export function prismaNotice(d: QueryDiscovery): string | undefined {
  const setup = d.prisma;
  if (!setup?.versions.length) return undefined;
  const versions = [...new Set(setup.versions.filter((v) => v.resolved).map((v) => v.version))];
  const problem = versions.map((v) => prismaVersionProblem(v)).find((x): x is string => !!x);
  // Limitation (documented since #18): once any model call is recognized, there's no notice, so a project where
  // some calls go through a recognized client and others through an unrecognized one gets no notice about the latter.
  const found = (d.prismaCalls?.length ?? 0) + d.unsupported.filter((u) => u.via === "prisma-model").length;
  const parts: string[] = [];
  if (problem) parts.push(`Prisma model calls aren't tested: ${problem}.`);
  if (!found) parts.push(`The project depends on @prisma/client${versions.length ? ` ${versions.join(", ")}` : ""}, but no Prisma model call was recognized in source. Crashpad follows clients created with new PrismaClient() and passed on through imports, returned by a project function, held in an exported object (db.client.user.findMany()), or injected as a class that extends PrismaClient (typed constructor parameters, as in NestJS). It doesn't follow a client kept only in a runtime cache (globalThis) with no visible initializer, a custom dependency-injection provider, or other indirection. Model calls may exist that weren't tested.`);
  return parts.length ? parts.join(" ") : undefined;
}
