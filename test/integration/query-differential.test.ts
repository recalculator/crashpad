import fs from "node:fs";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { discoverer } from "../../src/discovery/index.ts";
import { GitSource } from "../../src/source.ts";
import { runSuite, type SuiteResult } from "../../src/suite/runner.ts";
import { DB_URL, g, tempDir } from "../helpers/project.ts";

/**
 * Discovered application queries, generated data, cloning and differential execution,
 * end to end on REAL PostgreSQL with a REAL git repository and no Crashpad scenario file.
 * The project has migrations and source code only.
 */

const BASE_FILES: Record<string, string> = {
  "package.json": JSON.stringify({ name: "shop", private: true, dependencies: { pg: "^8" } }),
  "db/migrations/001_init.sql": `
CREATE TYPE order_status AS ENUM ('pending', 'paid', 'shipped');
CREATE TABLE customers (id serial PRIMARY KEY, email text NOT NULL UNIQUE, full_name text, "createdAt" timestamptz NOT NULL DEFAULT now());
CREATE TABLE orders (id serial PRIMARY KEY, customer_id int NOT NULL REFERENCES customers(id), status order_status NOT NULL DEFAULT 'pending', total_cents bigint NOT NULL CHECK (total_cents >= 0), note text);
CREATE TABLE order_items (order_id int NOT NULL REFERENCES orders(id), line int NOT NULL, sku varchar(32) NOT NULL, qty int NOT NULL DEFAULT 1, PRIMARY KEY (order_id, line));
`,
  "src/db.js": 'const { Pool } = require("pg");\nconst pool = new Pool();\nmodule.exports = { pool };\n',
  "src/customers.js": `const { pool } = require("./db");
exports.profile = (id) => pool.query("SELECT id, email, full_name FROM customers WHERE id = $1", [id]);
exports.big = () => pool.query("SELECT o.id, o.total_cents FROM orders o WHERE o.total_cents > $1 ORDER BY o.id", [100]);
exports.notes = () => pool.query("SELECT id, note FROM orders WHERE note IS NOT NULL ORDER BY id");
exports.items = (orderId) => pool.query("SELECT sku, qty FROM order_items WHERE order_id = $1 ORDER BY line", [orderId]);
exports.markPaid = (id) => pool.query("UPDATE orders SET status = 'paid' WHERE id = $1 RETURNING id, status", [id]);
exports.recent = () => pool.query('SELECT id, "createdAt", now() AS fetched_at FROM customers ORDER BY id');
exports.dynamic = (t) => pool.query(\`SELECT count(*) FROM \${t}\`);
`,
};

let repo: string;
let baseSha: string;

async function check(candidate: Record<string, string | null>, label: string): Promise<SuiteResult> {
  g(repo, "checkout", "-q", "-B", label, baseSha);
  for (const [f, c] of Object.entries(candidate)) {
    const p = path.join(repo, f);
    if (c === null) fs.rmSync(p, { force: true });
    else {
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, c);
    }
  }
  g(repo, "add", "-A");
  g(repo, "commit", "-q", "-m", label);
  const head = g(repo, "rev-parse", "HEAD");
  return runSuite({
    repoRoot: repo,
    projectDir: ".",
    base: { ref: "main", commit: baseSha, source: new GitSource(repo, baseSha, "main") },
    candidate: { label, commit: head, source: new GitSource(repo, head, label), code: { root: repo, commit: head } },
    databaseUrl: DB_URL,
    discover: discoverer(),
    deadlineMs: 120_000,
  });
}

const q = (r: SuiteResult, file: string, line: number) => r.report.database!.queries!.findings.find((f) => f.origin.path === file && f.origin.line === line)!;

beforeAll(() => {
  repo = tempDir("crashpad-qdiff-");
  g(repo, "init", "-q", "-b", "main");
  for (const [f, c] of Object.entries(BASE_FILES)) {
    fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true });
    fs.writeFileSync(path.join(repo, f), c);
  }
  g(repo, "add", "-A");
  g(repo, "commit", "-q", "-m", "baseline");
  baseSha = g(repo, "rev-parse", "HEAD");
});

describe("differential testing of discovered queries (no scenario file)", () => {
  it("passes an additive migration, explaining coverage instead of claiming completeness", async () => {
    const r = await check({ "db/migrations/002_add_phone.sql": "ALTER TABLE customers ADD COLUMN phone text;\n" }, "additive");
    const db = r.report.database!;
    expect(db.data!.rowsInserted).toBeGreaterThan(8);
    expect(db.data!.tables.map((t) => [t.table, t.inserted])).toEqual([["public.customers", 4], ["public.orders", 4], ["public.order_items", 4]]);
    const cov = db.queries!.coverage;
    expect(cov).toMatchObject({ found: 7, tested: 6, compared: 6, same: 6, runsOnMigrated: 0, regressions: 0, changed: 0, unsupported: 1 });
    expect(r.report.exitCode).toBe(0);
    expect(db.headline).toBe("6 of 6 compared application queries behave the same after the migration; 1 of 7 found weren't tested (see coverage)");
    const dbCov = r.report.coverage.find((c) => c.area === "database")!;
    expect(dbCov.status).toBe("partial");
    expect(dbCov.missing.join("\n")).toMatch(/1 query was found in source but couldn't be resolved/);
    // now() differs between identical runs: excluded from comparison, not a regression.
    expect(q(r, "src/customers.js", 7).notes.join(" ")).toMatch(/fetched_at differ between identical runs/);
    // Inputs are taken from the generated data and reported.
    expect(q(r, "src/customers.js", 2).params[0]).toMatchObject({ n: 1, source: "sampled-from-data", basis: "customers.id" });
    expect(db.effects!.observed.columnsAdded).toEqual([{ table: "public.customers", column: "phone", type: "text" }]);
  }, 180_000);

  it("catches a renamed column that baseline queries still use, with the PostgreSQL error and the query's location", async () => {
    const r = await check({ "db/migrations/002_rename.sql": "ALTER TABLE customers RENAME COLUMN full_name TO display_name;\n" }, "rename");
    const f = q(r, "src/customers.js", 2);
    expect(f.status).toBe("regression");
    expect(f.message).toBe('Works on the baseline schema, fails after the migration: undefined_column (42703): column "full_name" does not exist');
    expect(r.report.exitCode).toBe(1);
    expect(r.report.findings.find((x) => x.id === `database:query:${f.id}`)?.classification).toBe("regression");
    expect(r.report.database!.effects!.static).toContainEqual({ migration: "db/migrations/002_rename.sql", line: 1, warning: expect.stringMatching(/^renames column full_name to display_name/) });
  }, 180_000);

  it("reports a type change in result columns and data lost by a destructive migration, as observed facts", async () => {
    const r = await check({ "db/migrations/002_shrink.sql": "ALTER TABLE orders ALTER COLUMN total_cents TYPE integer USING least(total_cents, 2147483647)::integer;\nALTER TABLE orders DROP COLUMN note;\n" }, "shrink");
    const big = q(r, "src/customers.js", 3);
    expect(big.status).toBe("changed-result");
    expect(big.message).toMatch(/total_cents changed type from bigint to integer/);
    const notes = q(r, "src/customers.js", 4);
    expect(notes.status).toBe("regression");
    const eff = r.report.database!.effects!;
    expect(eff.observed.columnsRemoved).toEqual([{ table: "public.orders", column: "note", type: "text", nonNullValuesLost: expect.any(Number) }]);
    expect(eff.observed.columnsRemoved[0]!.nonNullValuesLost).toBeGreaterThan(0);
    expect(eff.observed.typeChanges).toEqual([{ table: "public.orders", column: "total_cents", from: "bigint", to: "integer" }]);
    // The boundary row held the bigint maximum; the USING clause changed its value.
    expect(eff.observed.valuesChanged.find((v) => v.column === "total_cents")?.rowsChanged).toBeGreaterThan(0);
    expect(eff.observed.tablesRewritten).toContain("public.orders");
    expect(eff.observed.locks.some((l) => l.relation === "public.orders" && l.mode === "AccessExclusiveLock")).toBe(true);
    expect(eff.notes.join(" ")).toMatch(/don't predict production timing or downtime/);
  }, 180_000);

  it("catches a write whose behavior changes because of a new constraint", async () => {
    const r = await check({ "db/migrations/002_status.sql": "ALTER TYPE order_status ADD VALUE 'cancelled';\nALTER TABLE orders ADD CONSTRAINT no_paid CHECK (status <> 'paid') NOT VALID;\n" }, "constraint");
    const w = q(r, "src/customers.js", 6);
    expect(w.category).toBe("write");
    expect(w.status).toBe("regression");
    expect(w.message).toMatch(/check_violation \(23514\)/);
  }, 180_000);

  it("checks a query added in the candidate against the migrated schema", async () => {
    const r = await check({
      "db/migrations/002_phone.sql": "ALTER TABLE customers ADD COLUMN phone text;\n",
      "src/phones.js": 'const { pool } = require("./db");\nexports.byPhone = (p) => pool.query("SELECT id FROM customers WHERE phone = $1", [p]);\nexports.broken = () => pool.query("SELECT id FROM customers WHERE mobile IS NOT NULL");\n',
    }, "new-code");
    const ok = q(r, "src/phones.js", 2);
    // Nothing to compare it with: it ran, which is reported separately from "same".
    expect(ok).toMatchObject({ question: "candidate-query-on-migrated-schema", status: "runs-on-migrated" });
    expect(r.report.database!.queries!.coverage).toMatchObject({ runsOnMigrated: 1, regressions: 1 });
    const bad = q(r, "src/phones.js", 3);
    expect(bad).toMatchObject({ question: "candidate-query-on-migrated-schema", status: "regression" });
    expect(bad.message).toMatch(/column "mobile" does not exist/);
  }, 180_000);
});

describe("comparison details (direct, real PostgreSQL)", () => {
  it("doesn't compare a write's stored state from a partial copy of a large table, and says so", async () => {
    const { PgServer } = await import("../../src/db/postgres.ts");
    const { compareQuery } = await import("../../src/queries/differential.ts");
    const { server } = await import("../helpers/project.ts");
    const a = PgServer.uniqueName("t_base");
    const b = PgServer.uniqueName("t_cand");
    await server.createDatabase(a);
    try {
      const s = await server.connect(a);
      await s.client.query("CREATE TABLE t (id int PRIMARY KEY, v text); INSERT INTO t SELECT g, 'x' FROM generate_series(1, 50) g;");
      await s.close();
      await server.createDatabase(b, a);
      const base = await server.connect(a);
      const cand = await server.connect(b);
      // A rewrite on the candidate changes the physical row order.
      await cand.client.query("ALTER TABLE t ALTER COLUMN v TYPE varchar(10); CLUSTER t USING t_pkey;");
      const q = { id: "w", via: "pg" as const, origin: { path: "w.js", line: 1, column: 1 }, sql: "UPDATE t SET v = 'y' WHERE id = 1", params: [], category: "write" as const };
      const f = await compareQuery(base, cand, q, { maxRows: 10, statementTimeoutMs: 5000, deadline: Date.now() + 60_000, sampleLimit: 3 }, "baseline-query-on-migrated-schema");
      expect(f.status).toBe("same");
      expect(f.notes.join(" ")).toMatch(/left in its table wasn't compared: the table holds more than 10 rows/);
      // Marked, so coverage counts it and the headline says it matched on the result only.
      expect(f.stateNotCompared).toMatch(/more than 10 rows/);
      expect(f.message).toMatch(/stored data not compared/);
      await base.close();
      await cand.close();
    } finally {
      await server.dropDatabase(b).catch(() => {});
      await server.dropDatabase(a).catch(() => {});
    }
  }, 60_000);
});
