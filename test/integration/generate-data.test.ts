import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { generateData, type DataGeneration } from "../../src/data/generate.ts";
import { PgServer, type PgSession } from "../../src/db/postgres.ts";
import { compareSnapshots, snapshot, staticWarnings } from "../../src/effects.ts";
import { DB_URL } from "../helpers/project.ts";

/** Synthetic data generation and migration-effect measurement on REAL PostgreSQL. */

const server = new PgServer(DB_URL);
let db: string;
let s: PgSession;
let gen: DataGeneration;
const rows = async (sql: string) => (await s.client.query(sql)).rows as Array<Record<string, string | null>>;

const SCHEMA = `
CREATE TYPE status AS ENUM ('draft', 'active', 'archived');
CREATE DOMAIN positive_int AS integer CHECK (VALUE > 0);
CREATE TABLE orgs (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, name varchar(20) NOT NULL UNIQUE, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE users (id serial PRIMARY KEY, org_id bigint NOT NULL REFERENCES orgs(id), email text NOT NULL, status status NOT NULL DEFAULT 'draft',
  manager_id int REFERENCES users(id), score numeric(5,2), tags text[], meta jsonb, uid uuid NOT NULL DEFAULT gen_random_uuid(),
  shout text GENERATED ALWAYS AS (upper(email)) STORED, UNIQUE (org_id, email), CHECK (score IS NULL OR score >= 0));
CREATE TABLE plans (org_id bigint NOT NULL REFERENCES orgs(id), code text NOT NULL, tier text NOT NULL CHECK (tier IN ('free', 'pro', 'enterprise')), seats positive_int NOT NULL, PRIMARY KEY (org_id, code));
CREATE TABLE subscriptions (id serial PRIMARY KEY, org_id bigint NOT NULL, plan_code text NOT NULL, FOREIGN KEY (org_id, plan_code) REFERENCES plans(org_id, code));
CREATE TABLE tokens (id serial PRIMARY KEY, user_id int REFERENCES users(id), org_id bigint REFERENCES orgs(id),
  CONSTRAINT one_owner CHECK ((user_id IS NULL AND org_id IS NOT NULL) OR (user_id IS NOT NULL AND org_id IS NULL)));
CREATE TABLE a (id int PRIMARY KEY, b_id int);
CREATE TABLE b (id int PRIMARY KEY, a_id int NOT NULL REFERENCES a(id));
ALTER TABLE a ADD FOREIGN KEY (b_id) REFERENCES b(id);
CREATE TABLE p (id int PRIMARY KEY, q_id int NOT NULL);
CREATE TABLE q (id int PRIMARY KEY, p_id int NOT NULL REFERENCES p(id));
ALTER TABLE p ADD FOREIGN KEY (q_id) REFERENCES q(id);
CREATE TABLE ranges (id int PRIMARY KEY, r int4range NOT NULL);
CREATE TABLE "Mixed Case" ("Id" int PRIMARY KEY, "Value" text NOT NULL, flag boolean NOT NULL UNIQUE);
`;

beforeAll(async () => {
  db = PgServer.uniqueName("gen");
  await server.createDatabase(db);
  s = await server.connect(db);
  await s.client.query(SCHEMA);
  gen = await generateData(s, { rowsPerTable: 4, timeoutMs: 5000 });
});

afterAll(async () => {
  await s?.close();
  await server.dropDatabase(db);
});

const t = (name: string) => gen.tables.find((x) => x.table === `public.${name}`)!;

describe("synthetic data from the catalog", () => {
  it("fills tables parent-first, honouring identity, defaults, generated columns, enums and domains", async () => {
    expect(t("orgs").inserted).toBe(4);
    expect(t("users").inserted).toBe(4);
    expect(gen.tables.findIndex((x) => x.table === "public.orgs")).toBeLessThan(gen.tables.findIndex((x) => x.table === "public.users"));
    const u = await rows("SELECT email, status::text, shout, uid FROM users ORDER BY id");
    expect(u.every((r) => r.shout === r.email!.toUpperCase())).toBe(true);
    expect(new Set(u.map((r) => r.status)).size).toBeGreaterThan(1);
    expect((await rows("SELECT min(seats) AS m FROM plans"))[0]!.m).not.toBeNull();
  });

  it("includes boundary values and NULLs, more than one representative row", async () => {
    const scores = (await rows("SELECT score::text FROM users ORDER BY id")).map((r) => r.score);
    expect(scores.some((x) => /^999\.9\d$/.test(x ?? ""))).toBe(true); // numeric(5,2) maximum range
    expect(scores).toContain(null);
    expect((await rows("SELECT max(length(email)) AS l FROM users"))[0]!.l).not.toBe("0");
  });

  it("satisfies composite foreign keys, CHECK lists and exactly-one-of constraints", async () => {
    expect(t("subscriptions").inserted).toBe(4);
    expect((await rows("SELECT count(*) AS n FROM subscriptions s JOIN plans p ON (p.org_id, p.code) = (s.org_id, s.plan_code)"))[0]!.n).toBe("4");
    expect((await rows("SELECT DISTINCT tier FROM plans")).every((r) => ["free", "pro", "enterprise"].includes(r.tier!))).toBe(true);
    expect(t("tokens").inserted).toBe(4);
    expect((await rows("SELECT count(*) AS n FROM tokens WHERE (user_id IS NULL) = (org_id IS NULL)"))[0]!.n).toBe("0");
  });

  it("links self-references and breaks a cycle at a nullable foreign key", async () => {
    expect((await rows("SELECT count(*) AS n FROM users WHERE manager_id IS NOT NULL"))[0]!.n).not.toBe("0");
    expect(t("a").inserted).toBe(4);
    expect(t("b").inserted).toBe(4);
    expect((await rows("SELECT count(*) AS n FROM a WHERE b_id IS NOT NULL"))[0]!.n).not.toBe("0");
  });

  it("reports what it can't generate instead of bypassing constraints", () => {
    expect(gen.skipped.map((x) => x.table).sort()).toEqual(["public.p", "public.q"]);
    expect(gen.skipped[0]!.reason).toMatch(/cycle of required foreign keys/);
    expect(t("ranges")).toMatchObject({ inserted: 0, failures: ["no generator for the required column r (int4range)"], unsupportedColumns: ["r (int4range)"] });
    // A unique boolean allows two rows; the rest are reported, not forced.
    expect(t("Mixed Case").inserted).toBe(2);
    expect(t("Mixed Case").failures[0]).toMatch(/23505/);
  });

  it("is deterministic", async () => {
    const other = PgServer.uniqueName("gen2");
    await server.createDatabase(other);
    const s2 = await server.connect(other);
    try {
      await s2.client.query(SCHEMA);
      await generateData(s2, { rowsPerTable: 4, timeoutMs: 5000 });
      const q = "SELECT email, score::text, tags::text, meta::text FROM users ORDER BY id";
      expect((await s2.client.query(q)).rows).toEqual((await s.client.query(q)).rows);
    } finally {
      await s2.close();
      await server.dropDatabase(other);
    }
  });
});

describe("observed migration effects", () => {
  it("reports removed columns with lost values, type changes, changed values and rewrites separately from static warnings", async () => {
    const before = await snapshot(s);
    const migration = "ALTER TABLE users DROP COLUMN meta;\nALTER TABLE users ALTER COLUMN score TYPE integer USING round(score)::integer;\nALTER TABLE orgs RENAME COLUMN name TO title;\n";
    await s.client.query(migration);
    const after = await snapshot(s);
    const o = compareSnapshots(before, after);
    expect(o.columnsRemoved).toEqual([{ table: "public.orgs", column: "name", type: "character varying(20)", nonNullValuesLost: 4 }, { table: "public.users", column: "meta", type: "jsonb", nonNullValuesLost: expect.any(Number) }]);
    expect(o.columnsRemoved[1]!.nonNullValuesLost).toBeGreaterThan(0);
    expect(o.typeChanges).toEqual([{ table: "public.users", column: "score", from: "numeric(5,2)", to: "integer" }]);
    expect(o.valuesChanged.find((v) => v.column === "score")!.rowsChanged).toBeGreaterThan(0);
    expect(o.tablesRewritten).toContain("public.users");
    // A rename is a removed + added column in the snapshot; the static warning names it.
    expect(o.columnsAdded).toContainEqual({ table: "public.orgs", column: "title", type: "character varying(20)" });
    const w = staticWarnings("m.sql", migration).map((x) => [x.line, x.warning.split(":")[0]]);
    expect(w).toEqual([[1, "drops column meta"], [2, "changes the type of score, which can rewrite the table and change query results"], [3, "renames column name to title"]]);
  });
});
