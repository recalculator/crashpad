import { createHash } from "node:crypto";
import type { PgSession } from "../db/postgres.ts";
import { quoteIdent } from "../db/postgres.ts";
import { parseStatements } from "../sql/parser.ts";

/**
 * Deterministic synthetic data for a disposable database, generated from PostgreSQL's
 * catalog: column types and modifiers, nullability, defaults, identity and generated
 * columns, primary keys, unique constraints and unique indexes, foreign keys (including
 * composite ones), enums, domains, and simple CHECK constraints.
 *
 * Rows are inserted parent-first, one at a time inside a savepoint, with every
 * constraint and trigger active. A row PostgreSQL rejects is retried with plainer
 * values and otherwise reported; nothing is forced in and nothing is read from any
 * database other than the disposable one being filled.
 */

export interface GenerateOptions {
  rowsPerTable: number;
  /** Per-statement timeout while inserting. */
  timeoutMs: number;
}

export const DEFAULT_GENERATE: GenerateOptions = { rowsPerTable: 4, timeoutMs: 5_000 };

export interface TableGeneration {
  table: string;
  /** Rows that existed before generation (from migrations or a seed). */
  existing: number;
  inserted: number;
  attempted: number;
  /** Why rows were not inserted, deduplicated. */
  failures: string[];
  /** Columns left to their default or NULL because Crashpad can't generate their type. */
  unsupportedColumns: string[];
}

export interface DataGeneration {
  tables: TableGeneration[];
  /** Tables skipped entirely, with the reason (for example a cycle of required foreign keys). */
  skipped: Array<{ table: string; reason: string }>;
  rowsInserted: number;
  durationMs: number;
}

interface Col {
  name: string;
  type: string;
  base: string;
  category: string;
  typtype: string;
  typid: number;
  typmod: number;
  notnull: boolean;
  hasDefault: boolean;
  defaultExpr: string | null;
  identity: string;
  generated: string;
  elem: string | null;
  enumLabels: string[] | null;
}

interface Fk {
  cols: string[];
  parent: string;
  parentCols: string[];
  deferrable: boolean;
}

interface Table {
  oid: number;
  key: string;
  ident: string;
  cols: Col[];
  pk: string[];
  uniques: string[][];
  fks: Fk[];
  checks: string[];
  /** CHECK definition → constraint name. */
  conNames: Map<string, string>;
}

/** Column names a constraint definition refers to. */
export function columnsIn(def: string): string[] {
  const out = new Set<string>();
  try {
    const st = parseStatements(`SELECT 1 WHERE ${def.replace(/^CHECK\s*/i, "").replace(/\s+NOT VALID$/i, "")}`)[0];
    const visit = (n: any) => {
      if (!n || typeof n !== "object") return;
      if (n.ColumnRef?.fields) {
        const f = n.ColumnRef.fields;
        const name = f[f.length - 1]?.String?.sval;
        if (name) out.add(name);
      }
      for (const v of Object.values(n)) {
        if (Array.isArray(v)) v.forEach(visit);
        else if (v && typeof v === "object") visit(v);
      }
    };
    visit(st?.node.whereClause);
  } catch {
    /* an unparseable definition only loses this retry strategy */
  }
  return [...out];
}

function conName(def: string, name: string, names: Map<string, string>): boolean {
  return names.get(def) === name;
}

/** Introspect user tables in the connected database. */
export async function introspect(s: PgSession): Promise<Table[]> {
  const c = s.client;
  const tables = (await c.query(`SELECT c.oid::int AS oid, n.nspname AS schema, c.relname AS name
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE c.relkind IN ('r', 'p') AND NOT c.relispartition
       AND n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg_toast%' AND n.nspname NOT LIKE 'pg_temp%'
       AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = c.oid AND d.deptype = 'e')
     ORDER BY 2, 3`)).rows.map((r: any) => ({ ...r, oid: Number(r.oid) })) as Array<{ oid: number; schema: string; name: string }>;
  const cols = (await c.query(`SELECT a.attrelid::int AS rel, a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type,
           a.atttypid::int AS typid, a.atttypmod AS typmod, a.attnotnull AS notnull, a.atthasdef AS hasdef,
           pg_get_expr(d.adbin, d.adrelid) AS defexpr, a.attidentity AS identity, a.attgenerated AS generated,
           t.typtype, t.typcategory AS category,
           CASE WHEN t.typtype = 'd' THEN bt.typname ELSE t.typname END AS base,
           CASE WHEN t.typtype = 'd' THEN bt.typtype ELSE t.typtype END AS basetyptype,
           CASE WHEN t.typtype = 'd' THEN bt.oid::int ELSE t.oid::int END AS baseoid,
           et.typname AS elem
      FROM pg_attribute a
      JOIN pg_type t ON t.oid = a.atttypid
      LEFT JOIN pg_type bt ON bt.oid = t.typbasetype
      LEFT JOIN pg_type et ON et.oid = (CASE WHEN t.typtype = 'd' THEN bt.typelem ELSE t.typelem END) AND (CASE WHEN t.typtype = 'd' THEN bt.typcategory ELSE t.typcategory END) = 'A'
      LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
     WHERE a.attnum > 0 AND NOT a.attisdropped AND a.attrelid = ANY($1::oid[])
     ORDER BY a.attrelid, a.attnum`, [tables.map((t) => t.oid)])).rows.map((r: any) => ({ ...r, rel: Number(r.rel), typmod: Number(r.typmod), baseoid: Number(r.baseoid) })) as any[];
  const enums = (await c.query("SELECT enumtypid::int AS typid, array_agg(enumlabel ORDER BY enumsortorder) AS labels FROM pg_enum GROUP BY enumtypid")).rows as Array<{ typid: number; labels: string | string[] }>;
  const enumMap = new Map(enums.map((e) => [Number(e.typid), Array.isArray(e.labels) ? e.labels : parseTextArray(e.labels)]));
  const cons = (await c.query(`SELECT conrelid::int AS rel, conname, contype, conkey::int[] AS conkey, confrelid::int AS frel, confkey::int[] AS confkey, condeferrable AS deferrable, pg_get_constraintdef(oid) AS def
      FROM pg_constraint WHERE contype IN ('p', 'u', 'f', 'c') AND conrelid = ANY($1::oid[])`, [tables.map((t) => t.oid)])).rows.map((r: any) => ({ ...r, rel: Number(r.rel), frel: Number(r.frel) })) as any[];
  const uidx = (await c.query(`SELECT indrelid::int AS rel, indkey::text AS keys FROM pg_index WHERE indisunique AND NOT indisprimary AND indexprs IS NULL AND indpred IS NULL AND indrelid = ANY($1::oid[])`, [tables.map((t) => t.oid)])).rows.map((r: any) => ({ ...r, rel: Number(r.rel) })) as Array<{ rel: number; keys: string }>;
  const attnames = (await c.query(`SELECT attrelid::int AS rel, attnum::int AS num, attname AS name FROM pg_attribute WHERE attnum > 0 AND NOT attisdropped AND attrelid = ANY($1::oid[])`, [tables.map((t) => t.oid)])).rows.map((r: any) => ({ ...r, rel: Number(r.rel), num: Number(r.num) })) as Array<{ rel: number; num: number; name: string }>;
  const nameOf = (rel: number, num: number) => attnames.find((a) => a.rel === rel && a.num === num)?.name ?? `#${num}`;
  const nums = (v: unknown): number[] => (Array.isArray(v) ? v.map(Number) : parseTextArray(String(v)).map(Number));
  const byOid = new Map<number, Table>();
  const out = tables.map((t) => {
    const tbl: Table = { oid: t.oid, key: `${t.schema}.${t.name}`, ident: `${quoteIdent(t.schema)}.${quoteIdent(t.name)}`, cols: [], pk: [], uniques: [], fks: [], checks: [], conNames: new Map() };
    byOid.set(t.oid, tbl);
    return tbl;
  });
  for (const r of cols) {
    const t = byOid.get(r.rel);
    if (!t) continue;
    t.cols.push({ name: r.name, type: r.type, base: r.base, category: r.category, typtype: r.basetyptype, typid: r.baseoid, typmod: r.typmod, notnull: r.notnull === true || r.notnull === "t", hasDefault: r.hasdef === true || r.hasdef === "t", defaultExpr: r.defexpr, identity: r.identity ?? "", generated: r.generated ?? "", elem: r.elem, enumLabels: enumMap.get(r.baseoid) ?? null });
  }
  for (const r of cons) {
    const t = byOid.get(r.rel);
    if (!t) continue;
    const names = nums(r.conkey).map((n) => nameOf(r.rel, n));
    if (r.contype === "p") t.pk = names;
    else if (r.contype === "u") t.uniques.push(names);
    else if (r.contype === "c") {
      t.checks.push(r.def);
      t.conNames.set(r.def, r.conname);
    }
    else if (r.contype === "f") {
      const parent = byOid.get(r.frel);
      if (parent) t.fks.push({ cols: names, parent: parent.key, parentCols: nums(r.confkey).map((n) => nameOf(r.frel, n)), deferrable: r.deferrable === true || r.deferrable === "t" });
    }
  }
  for (const r of uidx) {
    const t = byOid.get(r.rel);
    if (t) t.uniques.push(r.keys.split(" ").map((n) => nameOf(r.rel, Number(n))));
  }
  return out;
}

function parseTextArray(s: string): string[] {
  const inner = s.replace(/^\{|\}$/g, "");
  if (!inner) return [];
  const out: string[] = [];
  let cur = "";
  let q = false;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!;
    if (ch === '"') q = !q;
    else if (ch === "\\" && q) cur += inner[++i];
    else if (ch === "," && !q) {
      out.push(cur);
      cur = "";
    } else cur += ch;
  }
  out.push(cur);
  return out;
}

/** Order tables so parents come first. Edges through nullable FK columns are breakable. */
export function order(tables: Table[]): { ordered: Table[]; deferred: Map<string, Fk[]>; skipped: Array<{ table: string; reason: string }> } {
  const byKey = new Map(tables.map((t) => [t.key, t]));
  const nullable = (t: Table, fk: Fk) => fk.cols.every((c) => !t.cols.find((x) => x.name === c)?.notnull);
  const deferred = new Map<string, Fk[]>();
  const skipped: Array<{ table: string; reason: string }> = [];
  const done = new Set<string>();
  const ordered: Table[] = [];
  let remaining = tables.filter((t) => true);
  while (remaining.length) {
    const ready = remaining.filter((t) => t.fks.every((fk) => fk.parent === t.key || done.has(fk.parent) || !byKey.has(fk.parent)));
    if (ready.length) {
      for (const t of ready) {
        done.add(t.key);
        ordered.push(t);
      }
      remaining = remaining.filter((t) => !done.has(t.key));
      continue;
    }
    // A cycle: break it at a nullable foreign key (filled in after both tables have rows).
    let broke = false;
    for (const t of remaining) {
      const blocking = t.fks.filter((fk) => fk.parent !== t.key && !done.has(fk.parent) && byKey.has(fk.parent));
      if (blocking.length && blocking.every((fk) => nullable(t, fk))) {
        deferred.set(t.key, [...(deferred.get(t.key) ?? []), ...blocking]);
        t.fks = t.fks.filter((fk) => !blocking.includes(fk));
        broke = true;
        break;
      }
    }
    if (!broke) {
      for (const t of remaining) skipped.push({ table: t.key, reason: `part of a cycle of required foreign keys (${t.fks.filter((fk) => !done.has(fk.parent)).map((fk) => fk.parent).join(", ")}) that no nullable column can break` });
      break;
    }
  }
  return { ordered, deferred, skipped };
}

// ------------------------------------------------------------ values

function rand(seed: string): number {
  return createHash("sha256").update(seed).digest().readUInt32BE(0) / 2 ** 32;
}

function uuidFrom(seed: string): string {
  const h = createHash("sha256").update(seed).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/** varchar(n)/char(n) length, numeric precision/scale from the type modifier. */
function lengthOf(c: Col): number | null {
  if ((c.base === "varchar" || c.base === "bpchar") && c.typmod > 4) return c.typmod - 4;
  return null;
}
function numericSpec(c: Col): { p: number; s: number } | null {
  if (c.base !== "numeric" || c.typmod < 4) return null;
  const m = c.typmod - 4;
  return { p: (m >> 16) & 0xffff, s: m & 0xffff };
}

type Variant = "typical" | "boundary" | "minimal" | "alternate";
const VARIANTS: Variant[] = ["typical", "boundary", "minimal", "alternate"];

/**
 * A text literal for one value of `c` (PostgreSQL parses it with an explicit cast), or
 * undefined when Crashpad doesn't know how to generate the type.
 */
export function valueFor(c: Col, row: number, variant: Variant, seed: string, unique: boolean): string | undefined {
  const n = row + 1;
  const r = rand(`${seed}:${c.name}:${row}`);
  const base = c.base;
  if (c.enumLabels) return c.enumLabels.length ? c.enumLabels[row % c.enumLabels.length] : undefined;
  if (c.category === "A" && c.elem) {
    const e = valueFor({ ...c, base: c.elem, category: "", elem: null, typmod: -1 }, row, variant === "boundary" ? "typical" : variant, seed, false);
    if (e === undefined) return undefined;
    if (variant === "minimal") return "{}";
    const q = (x: string) => `"${x.replace(/["\\]/g, (m) => `\\${m}`)}"`;
    return `{${q(e)},${q(valueFor({ ...c, base: c.elem, category: "", elem: null, typmod: -1 }, row + 7, "alternate", seed, false) ?? e)}}`;
  }
  switch (base) {
    case "int2":
      return variant === "boundary" ? String(32767 - row) : variant === "minimal" ? String(unique ? -n : 0) : String(n + (variant === "alternate" ? 100 : 0));
    case "int4":
      return variant === "boundary" ? String(2147483647 - row) : variant === "minimal" ? String(unique ? -n : 0) : String(n + (variant === "alternate" ? 1000 : 0));
    case "int8":
      return variant === "boundary" ? (9223372036854775807n - BigInt(row)).toString() : variant === "minimal" ? String(unique ? -n : 0) : String(n + (variant === "alternate" ? 100000 : 0));
    case "numeric": {
      const spec = numericSpec(c);
      if (variant === "boundary" && spec) {
        const intDigits = spec.p - spec.s;
        const ip = intDigits > 0 ? "9".repeat(intDigits) : "0";
        return spec.s > 0 ? `${ip}.${"9".repeat(spec.s - 1)}${9 - (row % 10)}` : String(BigInt(ip) - BigInt(row));
      }
      if (variant === "minimal") return unique ? `0.${String(n).padStart(2, "0")}` : "0";
      const v = (n * 12.5 + Math.floor(r * 100) / 100).toFixed(spec ? Math.min(spec.s, 2) : 2);
      return spec && spec.p - spec.s < 3 ? (n / 100).toFixed(Math.min(spec.s, 2)) : v;
    }
    case "float4":
    case "float8":
      return variant === "boundary" ? (base === "float4" ? "3.4e38" : "1.7976931348623157e308") : variant === "minimal" ? (unique ? String(-n) : "0") : (n * 1.5 + r).toFixed(4);
    case "money":
      return variant === "minimal" ? "0" : `${n * 10}.50`;
    case "bool":
      return row % 2 === 0 ? "true" : "false";
    case "text":
    case "varchar":
    case "bpchar":
    case "citext":
    case "name": {
      const len = lengthOf(c);
      if (variant === "boundary") {
        const s = `Zoë ☃ 漢字 «${(seed.split(".").pop() ?? "")}.${c.name}» ${n} `;
        const target = len ?? 120;
        return (s.repeat(Math.ceil(target / s.length)) as string).slice(0, target - String(n).length) + String(n);
      }
      if (variant === "minimal" && !unique && !c.notnull) return "";
      // The table's name is part of every text value, so different tables never share a value by
      // accident (an application may keep two columns' values disjoint without a constraint).
      const tbl = (seed.split(".").pop() ?? "t").replace(/[^A-Za-z0-9]+/g, "").toLowerCase().slice(0, 12) || "t";
      const s = /e?mail/i.test(c.name) ? `${tbl}${n}@example.test` : /^url$|link|website|href/i.test(c.name) ? `${tbl}-${c.name.toLowerCase()}-${n}` : /slug|handle|username|login|url/i.test(c.name) ? `${tbl}-${c.name.toLowerCase()}-${n}` : `${tbl} ${c.name} ${n}${variant === "alternate" ? " (alt)" : ""}`;
      return len ? s.slice(0, Math.max(1, len - String(n).length)) + (len >= String(n).length + 1 ? String(n) : "") : s;
    }
    case "uuid":
      return uuidFrom(`${seed}:${c.name}:${row}`);
    case "date":
      return variant === "boundary" ? (row % 2 ? "9999-12-31" : "1970-01-01") : `2024-0${1 + (row % 9)}-${String(10 + row).padStart(2, "0")}`;
    case "timestamp":
      return variant === "boundary" ? "1970-01-01 00:00:00" : `2024-0${1 + (row % 9)}-${String(10 + row).padStart(2, "0")} 1${row % 10}:30:00`;
    case "timestamptz":
      return variant === "boundary" ? "1970-01-01 00:00:00+00" : `2024-0${1 + (row % 9)}-${String(10 + row).padStart(2, "0")} 1${row % 10}:30:00+00`;
    case "time":
    case "timetz":
      return `1${row % 10}:30:00`;
    case "interval":
      return variant === "minimal" ? "0" : `${n} days`;
    case "json":
    case "jsonb":
      return variant === "boundary" ? JSON.stringify({ nested: { list: [1, "two", null, true], unicode: "Zoë ☃" }, n }) : variant === "minimal" ? (unique ? JSON.stringify({ n }) : "{}") : JSON.stringify({ key: `value ${n}`, n });
    case "bytea":
      return `\\x${createHash("sha256").update(`${seed}${row}`).digest("hex").slice(0, 8)}`;
    case "inet":
      return `192.0.2.${(row % 250) + 1}`;
    case "cidr":
      return `10.${row % 250}.0.0/16`;
    case "macaddr":
      return `08:00:2b:01:02:${String(row % 100).padStart(2, "0")}`;
    case "tsvector":
      return `word${n} other`;
    case "point":
      return `(${n},${n * 2})`;
    case "xml":
      return `<v>${n}</v>`;
    case "oid":
      return String(n);
    default:
      return undefined;
  }
}

/** Values a simple CHECK constraint allows for a column: `col IN (...)` / `col = ANY (ARRAY[...])`. */
export function checkChoices(defs: string[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const def of defs) {
    let stmts;
    try {
      stmts = parseStatements(`SELECT 1 WHERE ${def.replace(/^CHECK\s*/i, "").replace(/\s+NOT VALID$/i, "")}`);
    } catch {
      continue;
    }
    const where = stmts[0]?.node.whereClause;
    const visit = (n: any) => {
      if (!n || typeof n !== "object") return;
      const e = n.A_Expr;
      if (e && (e.kind === "AEXPR_IN" || e.kind === "AEXPR_OP_ANY") && e.name?.[0]?.String?.sval === "=") {
        const col = colName(e.lexpr);
        const list = e.rexpr?.List?.items ?? e.rexpr?.A_ArrayExpr?.elements ?? e.rexpr?.TypeCast?.arg?.A_ArrayExpr?.elements;
        const vals = (list ?? []).map(constOf).filter((v: string | null): v is string => v !== null);
        if (col && vals.length) out.set(col, vals);
      }
      for (const v of Object.values(n)) {
        if (Array.isArray(v)) v.forEach(visit);
        else if (v && typeof v === "object") visit(v);
      }
    };
    visit(where);
  }
  return out;
}

function colName(n: any): string | null {
  const f = n?.ColumnRef?.fields ?? n?.TypeCast?.arg?.ColumnRef?.fields;
  return f ? (f[f.length - 1]?.String?.sval ?? null) : null;
}
function constOf(n: any): string | null {
  const c = n?.A_Const ?? n?.TypeCast?.arg?.A_Const;
  if (!c) return null;
  if (c.sval) return c.sval.sval;
  if (c.ival) return String(c.ival.ival ?? 0);
  if (c.fval) return c.fval.fval;
  if (c.boolval) return String(c.boolval.boolval ?? false);
  return null;
}

// ------------------------------------------------------------ generation

const SERIAL_DEFAULT = /^nextval\(/;

export async function generateData(s: PgSession, opts: GenerateOptions = DEFAULT_GENERATE): Promise<DataGeneration> {
  const started = Date.now();
  const tables = await introspect(s);
  const { ordered, deferred, skipped } = order(tables);
  const c = s.client;
  const results: TableGeneration[] = [];
  let rowsInserted = 0;
  await c.query("BEGIN");
  try {
    await c.query(`SET LOCAL statement_timeout = ${Math.max(1, Math.floor(opts.timeoutMs))}`);
    for (const t of ordered) {
      const existing = Number((await c.query(`SELECT count(*)::int AS n FROM ${t.ident}`)).rows[0].n);
      const res: TableGeneration = { table: t.key, existing, inserted: 0, attempted: 0, failures: [], unsupportedColumns: [] };
      results.push(res);
      const choices = checkChoices(t.checks);
      const uniqueCols = new Set([...t.pk, ...t.uniques.flat()]);
      const deferredCols = new Set((deferred.get(t.key) ?? []).flatMap((fk) => fk.cols));
      // Candidate parent rows for each foreign key (deterministic order).
      const parents = new Map<Fk, string[][]>();
      for (const fk of t.fks) {
        if (fk.parent === t.key) continue;
        const pt = tables.find((x) => x.key === fk.parent)!;
        const r = await c.query({ text: `SELECT ${fk.parentCols.map(quoteIdent).join(", ")} FROM ${pt.ident} WHERE ${fk.parentCols.map((x) => `${quoteIdent(x)} IS NOT NULL`).join(" AND ")} ORDER BY ${fk.parentCols.map((_, i) => i + 1).join(", ")} LIMIT 200`, rowMode: "array" });
        parents.set(fk, r.rows.map((row: unknown[]) => row.map((v) => (v === null ? null : String(v))) as string[]));
      }
      const checkCols = new Map<string, string[]>();
      for (const def of t.checks) checkCols.set(def, columnsIn(def).filter((x) => t.cols.some((cc) => cc.name === x && !cc.notnull)));
      for (let row = 0; row < opts.rowsPerTable; row++) {
        res.attempted++;
        let ok = false;
        let lastErr = "";
        // First the row's own variant, then plainer values if PostgreSQL rejects it.
        const tries: Array<{ variant: Variant; nulls: Set<string> }> = [VARIANTS[row % VARIANTS.length]!, "typical", "alternate"].map((v) => ({ variant: v as Variant, nulls: new Set<string>() }));
        for (let attempt = 0; attempt < tries.length && !ok && attempt < 12; attempt++) {
          const variant = tries[attempt]!.variant;
          const nulls = tries[attempt]!.nulls;
          const names: string[] = [];
          const vals: string[] = [];
          const casts: string[] = [];
          let impossible = "";
          const fkCols = new Set<string>();
          for (const fk of t.fks) {
            if (fk.parent === t.key) {
              // Self-references are filled after the table has rows (left NULL here when allowed).
              const req = fk.cols.some((x) => t.cols.find((cc) => cc.name === x)?.notnull);
              if (req) impossible = `the required self-referencing foreign key (${fk.cols.join(", ")}) needs an existing row of the same table`;
              for (const x of fk.cols) fkCols.add(x);
              continue;
            }
            const cand = parents.get(fk) ?? [];
            const nullableFk = fk.cols.every((x) => !t.cols.find((cc) => cc.name === x)?.notnull);
            if (nullableFk && fk.cols.some((x) => nulls.has(x))) {
              for (const x of fk.cols) fkCols.add(x);
              continue;
            }
            if (!cand.length) {
              if (!nullableFk) impossible = `the referenced table ${fk.parent} has no rows`;
              for (const x of fk.cols) fkCols.add(x);
              continue;
            }
            // Leave nullable foreign keys empty in the "minimal" variant to cover NULL references,
            // except the first one when a table has several: a row that references nothing at all
            // is usually an orphan the application never creates.
            const nullableFks = t.fks.filter((f) => f.parent !== t.key && f.cols.every((x) => !t.cols.find((cc) => cc.name === x)?.notnull));
            const keepOne = nullableFks.length > 1 && nullableFks[0] === fk;
            if (variant === "minimal" && nullableFk && !keepOne) {
              for (const x of fk.cols) fkCols.add(x);
              continue;
            }
            const pick = cand[(row + attempt) % cand.length]!;
            fk.cols.forEach((x, i) => {
              if (fkCols.has(x)) return;
              fkCols.add(x);
              const col = t.cols.find((cc) => cc.name === x)!;
              names.push(x);
              vals.push(pick[i]!);
              casts.push(col.type);
            });
          }
          if (impossible) {
            lastErr = impossible;
            break;
          }
          for (const col of t.cols) {
            if (fkCols.has(col.name) || deferredCols.has(col.name) || nulls.has(col.name)) continue;
            if (col.generated || col.identity === "a") continue;
            const serial = col.identity === "d" || (col.hasDefault && SERIAL_DEFAULT.test(col.defaultExpr ?? ""));
            if (serial) continue;
            if (col.hasDefault && variant === "typical" && !uniqueCols.has(col.name)) continue;
            if (!col.notnull && variant === "minimal" && !uniqueCols.has(col.name)) continue; // NULL
            const allowed = choices.get(col.name);
            let v = allowed ? allowed[(row + attempt) % allowed.length] : valueFor(col, row, variant, t.key, uniqueCols.has(col.name));
            if (v === undefined) {
              if (!res.unsupportedColumns.includes(`${col.name} (${col.type})`)) res.unsupportedColumns.push(`${col.name} (${col.type})`);
              if (col.notnull && !col.hasDefault) {
                impossible = `no generator for the required column ${col.name} (${col.type})`;
                break;
              }
              continue;
            }
            names.push(col.name);
            vals.push(v);
            casts.push(col.type);
          }
          if (impossible) {
            lastErr = impossible;
            break;
          }
          const sql = names.length
            ? `INSERT INTO ${t.ident} (${names.map(quoteIdent).join(", ")}) VALUES (${names.map((_, i) => `$${i + 1}::${casts[i]}`).join(", ")})`
            : `INSERT INTO ${t.ident} DEFAULT VALUES`;
          await c.query("SAVEPOINT crashpad_row");
          try {
            await c.query(sql, vals);
            await c.query("RELEASE SAVEPOINT crashpad_row");
            ok = true;
          } catch (err) {
            await c.query("ROLLBACK TO SAVEPOINT crashpad_row");
            const e = err as { code?: string; message: string; constraint?: string };
            lastErr = `${e.code ? `${e.code} ` : ""}${e.message}`;
            if (e.code === "57014") break;
            if (e.code === "23514" && e.constraint) {
              // e.g. CHECK ((a IS NULL) <> (b IS NULL)): try each nullable column it mentions as NULL.
              const def = [...checkCols.keys()].find((d) => conName(d, e.constraint!, t.conNames));
              for (const col of def ? checkCols.get(def)! : []) {
                if (nulls.has(col)) continue;
                const next = new Set([...nulls, col]);
                if (!tries.some((x) => x.variant === variant && [...x.nulls].sort().join() === [...next].sort().join())) tries.push({ variant, nulls: next });
              }
            }
          }
        }
        if (ok) {
          res.inserted++;
          rowsInserted++;
        } else if (lastErr && !res.failures.includes(lastErr)) res.failures.push(lastErr);
      }
      // Self-references: point the later rows at the first row, so hierarchies are non-empty.
      for (const fk of t.fks.filter((x) => x.parent === t.key)) {
        if (res.inserted < 2) continue;
        await c.query("SAVEPOINT crashpad_row");
        try {
          await c.query(`UPDATE ${t.ident} SET (${fk.cols.map(quoteIdent).join(", ")}) = (SELECT ${fk.parentCols.map(quoteIdent).join(", ")} FROM ${t.ident} ORDER BY ctid LIMIT 1) WHERE ctid IN (SELECT ctid FROM ${t.ident} ORDER BY ctid OFFSET 1 LIMIT ${Math.max(1, res.inserted - 2)})`);
          await c.query("RELEASE SAVEPOINT crashpad_row");
        } catch (err) {
          await c.query("ROLLBACK TO SAVEPOINT crashpad_row");
          res.failures.push(`couldn't link rows through ${fk.cols.join(", ")}: ${(err as Error).message}`);
        }
      }
    }
    // Fill foreign keys deferred to break cycles, now that both sides have rows.
    for (const [key, fks] of deferred) {
      const t = tables.find((x) => x.key === key)!;
      for (const fk of fks) {
        const pt = tables.find((x) => x.key === fk.parent)!;
        await c.query("SAVEPOINT crashpad_row");
        try {
          await c.query(`UPDATE ${t.ident} AS child SET (${fk.cols.map(quoteIdent).join(", ")}) = (SELECT ${fk.parentCols.map((x) => `p.${quoteIdent(x)}`).join(", ")} FROM ${pt.ident} AS p ORDER BY 1 LIMIT 1) WHERE ${fk.cols.map((x) => `child.${quoteIdent(x)} IS NULL`).join(" AND ")} AND child.ctid IN (SELECT ctid FROM ${t.ident} ORDER BY ctid LIMIT 1)`);
          await c.query("RELEASE SAVEPOINT crashpad_row");
        } catch (err) {
          await c.query("ROLLBACK TO SAVEPOINT crashpad_row");
          results.find((r) => r.table === key)?.failures.push(`couldn't fill ${fk.cols.join(", ")} after breaking a foreign-key cycle: ${(err as Error).message}`);
        }
      }
    }
    await c.query("COMMIT");
  } catch (err) {
    await c.query("ROLLBACK").catch(() => {});
    throw err;
  }
  return { tables: results, skipped, rowsInserted, durationMs: Date.now() - started };
}
