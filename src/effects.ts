import { quoteIdent, type PgServer, type PgSession } from "./db/postgres.ts";
import { parseStatements, walk } from "./sql/parser.ts";

/**
 * What the candidate migrations did to the disposable database, measured rather than
 * predicted. A snapshot is taken of the cloned baseline (with its synthetic data) before
 * the new migrations run and again afterwards; locks are sampled from a second connection
 * while each migration runs. Static warnings (what a statement is known to do) are kept
 * separate from observations. None of this predicts production downtime: the database
 * is small, idle and synthetic.
 */

export interface TableSnap {
  oid: string;
  key: string;
  filenode: string;
  rows: number;
  columns: Array<{ name: string; type: string; nonNull: number }>;
  pk: string[];
  /** pk text → { column → value text }, for tables with a primary key (bounded). */
  data: Map<string, Record<string, string | null>> | null;
}

export interface MigrationEffects {
  observed: {
    tablesRemoved: Array<{ table: string; rows: number }>;
    tablesAdded: string[];
    columnsRemoved: Array<{ table: string; column: string; type: string; nonNullValuesLost: number }>;
    columnsAdded: Array<{ table: string; column: string; type: string }>;
    typeChanges: Array<{ table: string; column: string; from: string; to: string }>;
    rowCountChanges: Array<{ table: string; before: number; after: number }>;
    valuesChanged: Array<{ table: string; column: string; rowsChanged: number; rowsCompared: number }>;
    tablesRewritten: string[];
    locks: Array<{ migration: string; relation: string; mode: string }>;
    durations: Array<{ migration: string; ms: number }>;
  };
  /** Known consequences of the statements themselves, independent of the data. */
  static: Array<{ migration: string; line: number; warning: string }>;
  notes: string[];
}

const DATA_ROW_LIMIT = 2000;

export async function snapshot(s: PgSession): Promise<Map<string, TableSnap>> {
  const c = s.client;
  const tables = (await c.query(`SELECT c.oid::text AS oid, n.nspname || '.' || c.relname AS key, pg_relation_filenode(c.oid)::text AS filenode,
        quote_ident(n.nspname) || '.' || quote_ident(c.relname) AS ident
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE c.relkind IN ('r', 'p') AND n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg_toast%'
     ORDER BY 2`)).rows as Array<{ oid: string; key: string; filenode: string; ident: string }>;
  const out = new Map<string, TableSnap>();
  for (const t of tables) {
    const cols = (await c.query(`SELECT a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type FROM pg_attribute a WHERE a.attrelid = $1::oid AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum`, [t.oid])).rows as Array<{ name: string; type: string }>;
    const pk = (await c.query(`SELECT a.attname AS name FROM pg_index i JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey) WHERE i.indrelid = $1::oid AND i.indisprimary ORDER BY array_position(i.indkey, a.attnum)`, [t.oid])).rows.map((r: { name: string }) => r.name);
    const counts = cols.length ? (await c.query({ text: `SELECT count(*)${cols.map((x) => `, count(${quoteIdent(x.name)})`).join("")} FROM ${t.ident}`, rowMode: "array" })).rows[0] as string[] : [String(((await c.query({ text: `SELECT count(*) FROM ${t.ident}`, rowMode: "array" })).rows[0] as unknown[])[0])];
    let data: TableSnap["data"] = null;
    if (pk.length && Number(counts[0]) <= DATA_ROW_LIMIT) {
      data = new Map();
      const r = await c.query({ text: `SELECT ${pk.map((k) => `${quoteIdent(k)}::text`).join(" || '|' || ")}, ${cols.map((x) => `${quoteIdent(x.name)}::text`).join(", ")} FROM ${t.ident}`, rowMode: "array" });
      for (const row of r.rows as (string | null)[][]) {
        const rec: Record<string, string | null> = {};
        cols.forEach((x, i) => (rec[x.name] = row[i + 1] ?? null));
        data.set(String(row[0]), rec);
      }
    }
    out.set(t.key, { oid: t.oid, key: t.key, filenode: t.filenode, rows: Number(counts[0]), columns: cols.map((x, i) => ({ ...x, nonNull: Number(counts[i + 1] ?? 0) })), pk, data });
  }
  return out;
}

export function compareSnapshots(before: Map<string, TableSnap>, after: Map<string, TableSnap>): Omit<MigrationEffects["observed"], "locks" | "durations"> {
  const o: Omit<MigrationEffects["observed"], "locks" | "durations"> = { tablesRemoved: [], tablesAdded: [], columnsRemoved: [], columnsAdded: [], typeChanges: [], rowCountChanges: [], valuesChanged: [], tablesRewritten: [] };
  const afterByOid = new Map([...after.values()].map((t) => [t.oid, t]));
  for (const b of before.values()) {
    // Follow a table across renames by its oid.
    const a = afterByOid.get(b.oid);
    if (!a) {
      o.tablesRemoved.push({ table: b.key, rows: b.rows });
      continue;
    }
    if (a.filenode !== b.filenode) o.tablesRewritten.push(a.key === b.key ? a.key : `${b.key} (now ${a.key})`);
    if (a.rows !== b.rows) o.rowCountChanges.push({ table: a.key, before: b.rows, after: a.rows });
    for (const col of b.columns) {
      const ac = a.columns.find((x) => x.name === col.name);
      if (!ac) o.columnsRemoved.push({ table: b.key, column: col.name, type: col.type, nonNullValuesLost: col.nonNull });
      else if (ac.type !== col.type) o.typeChanges.push({ table: a.key, column: col.name, from: col.type, to: ac.type });
    }
    for (const col of a.columns) if (!b.columns.some((x) => x.name === col.name)) o.columnsAdded.push({ table: a.key, column: col.name, type: col.type });
    if (b.data && a.data && b.pk.join() === a.pk.join()) {
      for (const col of b.columns) {
        if (!a.columns.some((x) => x.name === col.name)) continue;
        let changed = 0;
        let compared = 0;
        for (const [k, rec] of b.data) {
          const ar = a.data.get(k);
          if (!ar) continue;
          compared++;
          if ((rec[col.name] ?? null) !== (ar[col.name] ?? null)) changed++;
        }
        if (changed) o.valuesChanged.push({ table: a.key, column: col.name, rowsChanged: changed, rowsCompared: compared });
      }
    }
  }
  const beforeOids = new Set([...before.values()].map((t) => t.oid));
  for (const a of after.values()) if (!beforeOids.has(a.oid)) o.tablesAdded.push(a.key);
  return o;
}

/** Statements whose effect is known without data (warnings, not observations). */
export function staticWarnings(file: string, sql: string): MigrationEffects["static"] {
  const out: MigrationEffects["static"] = [];
  let stmts;
  try {
    stmts = parseStatements(sql);
  } catch {
    return out;
  }
  const lineAt = (off: number) => sql.slice(0, off).split("\n").length;
  for (const st of stmts) {
    const line = lineAt(st.start + (sql.slice(st.start).length - sql.slice(st.start).trimStart().length));
    const n = st.node;
    if (st.kind === "DropStmt" && n.removeType === "OBJECT_TABLE") out.push({ migration: file, line, warning: "drops a table and all of its data" });
    if (st.kind === "TruncateStmt") out.push({ migration: file, line, warning: "deletes every row of a table" });
    if (st.kind === "DeleteStmt" && !n.whereClause) out.push({ migration: file, line, warning: "deletes every row of a table (no WHERE clause)" });
    if (st.kind === "UpdateStmt" && !n.whereClause) out.push({ migration: file, line, warning: "updates every row of a table (no WHERE clause)" });
    if (st.kind === "RenameStmt") out.push({ migration: file, line, warning: `renames ${String(n.renameType ?? "").replace("OBJECT_", "").toLowerCase()} ${n.subname ?? n.relation?.relname ?? ""} to ${n.newname}: queries using the old name fail until the application changes` });
    if (st.kind === "IndexStmt" && !n.concurrent) out.push({ migration: file, line, warning: "creates an index without CONCURRENTLY, which blocks writes to the table while it builds" });
    if (st.kind === "AlterTableStmt") {
      walk(n, (tag, v) => {
        if (tag !== "AlterTableCmd") return;
        const sub = v.subtype as string;
        if (sub === "AT_DropColumn") out.push({ migration: file, line, warning: `drops column ${v.name}: its data is lost and queries using it fail` });
        if (sub === "AT_AlterColumnType") out.push({ migration: file, line, warning: `changes the type of ${v.name}, which can rewrite the table and change query results` });
        if (sub === "AT_SetNotNull") out.push({ migration: file, line, warning: `makes ${v.name} NOT NULL, which scans the table and fails if any row is NULL` });
        if (sub === "AT_AddConstraint" && v.def?.Constraint && !v.def.Constraint.skip_validation) out.push({ migration: file, line, warning: `adds a ${String(v.def.Constraint.contype ?? "").replace("CONSTR_", "").toLowerCase()} constraint that is validated against existing rows` });
      });
    }
  }
  return out;
}

/** Table locks held by the current transaction (run just before COMMIT). */
export const HELD_LOCKS = `SELECT n.nspname || '.' || c.relname AS relation, l.mode
    FROM pg_locks l JOIN pg_class c ON c.oid = l.relation JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE l.pid = pg_backend_pid() AND l.granted AND l.locktype = 'relation' AND c.relkind IN ('r', 'p')
     AND n.nspname NOT IN ('pg_catalog', 'information_schema')`;

/** Sample the locks a backend holds while `work` runs. */
export async function sampleLocks<T>(server: PgServer, db: string, pid: number, work: () => Promise<T>, intervalMs = 5): Promise<{ result: T; locks: Array<{ relation: string; mode: string }> }> {
  const mon = await server.connect(db);
  const seen = new Map<string, { relation: string; mode: string }>();
  let stop = false;
  const loop = (async () => {
    while (!stop) {
      try {
        const r = await mon.client.query(`SELECT coalesce(n.nspname || '.' || c.relname, l.locktype) AS relation, l.mode
            FROM pg_locks l LEFT JOIN pg_class c ON c.oid = l.relation LEFT JOIN pg_namespace n ON n.oid = c.relnamespace
           WHERE l.pid = $1 AND l.granted AND l.locktype = 'relation' AND (n.nspname IS NULL OR n.nspname NOT IN ('pg_catalog', 'information_schema')) AND c.relkind IN ('r', 'p')`, [pid]);
        for (const row of r.rows as Array<{ relation: string; mode: string }>) seen.set(`${row.relation}:${row.mode}`, row);
      } catch {
        /* sampling is best-effort */
      }
      await new Promise((res) => setTimeout(res, intervalMs));
    }
  })();
  try {
    const result = await work();
    return { result, locks: [...seen.values()] };
  } finally {
    stop = true;
    await loop;
    await mon.close();
  }
}

export const EFFECT_NOTES = [
  "Measured on a small disposable database with synthetic rows; durations and locks don't predict production timing or downtime.",
  "Locks are the table locks the migration's transaction held when it finished (PostgreSQL keeps them until COMMIT), plus samples from a second connection for scripts that couldn't run as one transaction. A lock listed here doesn't mean anything waited on it.",
  "A destructive change can be intentional; these are facts about what happened, not judgements.",
];
