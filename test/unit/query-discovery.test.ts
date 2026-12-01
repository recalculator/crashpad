import path from "node:path";
import { describe, expect, it } from "vitest";
import { discoverQueries } from "../../src/queries/extract.ts";
import { prismaNotice } from "../../src/queries/differential.ts";
import { FsSource, type Source } from "../../src/source.ts";
import type { QueryDiscovery } from "../../src/queries/types.ts";

/** An in-memory project for small cases. */
class MemSource implements Source {
  readonly label = "memory";
  private files: Map<string, string>;
  constructor(files: Record<string, string>) {
    this.files = new Map(Object.entries(files));
  }
  async readFile(rel: string) {
    return this.files.get(rel.replace(/^\.\//, "")) ?? null;
  }
  private entries(rel: string) {
    const pre = rel === "." ? "" : `${rel}/`;
    return [...this.files.keys()].filter((f) => f.startsWith(pre)).map((f) => f.slice(pre.length));
  }
  async listFiles(rel: string) {
    const e = this.entries(rel);
    return e.length ? [...new Set(e.filter((x) => !x.includes("/")))].sort() : null;
  }
  async listDirs(rel: string) {
    const e = this.entries(rel);
    return e.length ? [...new Set(e.filter((x) => x.includes("/")).map((x) => x.split("/")[0]!))].sort() : null;
  }
}

const at = (d: QueryDiscovery, file: string, line: number) => d.queries.find((q) => q.origin.path === file && q.origin.line === line);
const unsupportedAt = (d: QueryDiscovery, file: string, line: number) => d.unsupported.find((q) => q.origin.path === file && q.origin.line === line);

describe("query discovery: fixture app", async () => {
  const d = await discoverQueries(new FsSource(path.join(import.meta.dirname, "../fixtures/discovery/app")), ".");

  it("finds node-postgres queries: literals, imported constants, config objects, wrappers, pool.connect() clients", () => {
    expect(at(d, "src/users.ts", 5)).toMatchObject({ via: "pg", category: "read", sql: 'SELECT id, email, "displayName" FROM users WHERE id = $1', params: [{ kind: "runtime", expr: "id" }], origin: { column: 26 } });
    expect(at(d, "src/users.ts", 10)?.sql).toMatch(/^SELECT u\.id, u\.email\s+FROM users AS u/);
    expect(at(d, "src/users.ts", 14)).toMatchObject({ category: "write", params: [{ kind: "runtime", expr: "id" }, { kind: "runtime", expr: "name" }] });
    expect(at(d, "src/users.ts", 18)?.params).toEqual([{ kind: "literal", value: "paid" }]);
    expect(at(d, "src/users.ts", 29)).toMatchObject({ category: "write", sql: "DELETE FROM sessions WHERE expires_at < now()" });
  });

  it("finds postgres.js and Prisma raw templates with interpolations as bound parameters", () => {
    expect(at(d, "src/pgjs.ts", 5)).toMatchObject({ via: "postgres-js", sql: "SELECT id, total FROM orders WHERE created_at > $1 LIMIT $2", params: [{ kind: "runtime", expr: "since" }, { kind: "literal", value: 50 }] });
    expect(at(d, "src/prisma.ts", 7)).toMatchObject({ via: "prisma-raw", sql: 'SELECT count(*) AS n FROM "Membership" WHERE "orgId" = $1' });
    expect(at(d, "src/prisma.ts", 8)).toMatchObject({ category: "write", params: [{ kind: "literal", value: "admin" }, { kind: "runtime", expr: "orgId" }] });
  });

  it("compiles Drizzle chains with the real library against tables rebuilt from the schema module", () => {
    const sel = at(d, "src/drizzle/queries.ts", 6)!;
    expect(sel.sql).toBe('select "members"."id", "members"."display_name" from "members" inner join "orgs" on "orgs"."id" = "members"."org_id" where ("members"."org_id" = $1 and "orgs"."name" = $2) order by "members"."id" desc limit $3');
    expect(sel.params).toEqual([{ kind: "runtime", expr: "orgId" }, { kind: "literal", value: "acme" }, { kind: "literal", value: 10 }]);
    expect(sel.compiledWith).toMatch(/^drizzle-orm \d/);
    expect(at(d, "src/drizzle/queries.ts", 10)).toMatchObject({ category: "write", sql: expect.stringContaining('insert into "members"') });
    expect(at(d, "src/drizzle/queries.ts", 14)?.sql).toBe('SELECT count(*) FROM "members" WHERE "members"."org_id" = $1');
    expect(at(d, "src/drizzle/queries.ts", 24)?.sql).toContain('from "members" "members" where "members"."id" = $1');
    expect(at(d, "src/drizzle/queries.ts", 29)).toMatchObject({ category: "write", sql: 'update "members" set "org_id" = $1 where "members"."org_id" = $2' });
  });

  it("compiles Kysely chains, expression-builder callbacks and sql templates", () => {
    expect(at(d, "src/kysely.ts", 9)?.sql).toBe('select "id", "first_name" from "person" where ("age" >= $1 and "first_name" is not null)');
    expect(at(d, "src/kysely.ts", 13)).toMatchObject({ category: "write", params: [{ kind: "runtime", expr: "name" }, { kind: "literal", value: 30 }] });
    expect(at(d, "src/kysely.ts", 17)?.sql).toBe("SELECT max(age) AS n FROM person");
  });

  it("finds queries in .sql files outside migrations, skipping schema and seed scripts", () => {
    expect(d.queries.filter((q) => q.via === "sql-file").map((q) => [q.origin.line, q.category])).toEqual([[2, "read"], [5, "write"]]);
    expect(d.excluded).toContainEqual({ path: "db/seed.sql", reason: expect.stringMatching(/schema or seed script/) });
    expect(d.excluded).toContainEqual({ path: "migrations/", reason: expect.stringMatching(/migrations/) });
    expect(d.excluded).toContainEqual({ path: "test/", reason: "tests" });
  });

  it("reports what it can't resolve, with the reason, instead of testing it", () => {
    expect(unsupportedAt(d, "src/users.ts", 22)?.reason).toMatch(/built at runtime/);
    expect(unsupportedAt(d, "src/pgjs.ts", 7)?.reason).toMatch(/SQL fragment or helper/);
    expect(unsupportedAt(d, "src/prisma.ts", 9)).toMatchObject({ via: "prisma-model", category: "read", reason: expect.stringMatching(/query engine generates this SQL at runtime/) });
    expect(unsupportedAt(d, "src/drizzle/queries.ts", 18)?.reason).toMatch(/built in several steps/);
    expect(unsupportedAt(d, "src/kysely.ts", 21)?.reason).toMatch(/only known at runtime \(sort === "asc"/);
    expect(unsupportedAt(d, "src/other.ts", 9)?.via).toBe("unrecognized-client");
  });

  it("doesn't treat unrelated query() methods, documentation strings, transaction control or wrapper bodies as queries", () => {
    const all = [...d.queries.map((q) => q.origin), ...d.unsupported.map((q) => q.origin)];
    expect(all.filter((o) => o.path === "src/other.ts").map((o) => o.line)).toEqual([9]);
    expect(all.some((o) => o.path === "src/db.ts")).toBe(false);
    expect(all.some((o) => o.path === "src/users.ts" && o.line === 28)).toBe(false);
    expect(d.queries.some((q) => q.origin.path.startsWith("test/") || q.origin.path.startsWith("migrations/"))).toBe(false);
  });

  it("lists the clients it recognized", () => {
    expect(d.clients.map((c) => c.replace(/ \(.*\)$/, ""))).toEqual(expect.arrayContaining(["Drizzle database", "Kysely instance", "Prisma Client", "node-postgres client", "node-postgres query wrapper query()", "postgres.js client"]));
  });
});

describe("query discovery: edge cases", () => {
  it("follows aliased imports, CommonJS require and re-exports", async () => {
    const d = await discoverQueries(new MemSource({
      "lib/pg.js": 'const { Pool: PgPool } = require("pg");\nconst db = new PgPool();\nmodule.exports = { db };\n',
      "lib/index.ts": 'export { db as database } from "./pg.js";\n',
      "src/a.ts": 'import { database } from "../lib";\nexport const f = () => database.query(\'SELECT "Weird ""Name""" FROM "Order" o WHERE o."userId" = $1\', [7]);\n',
    }));
    expect(d.queries).toHaveLength(1);
    expect(d.queries[0]).toMatchObject({ sql: 'SELECT "Weird ""Name""" FROM "Order" o WHERE o."userId" = $1', params: [{ kind: "literal", value: 7 }] });
  });

  it("supports monorepo packages with their own tsconfig path aliases", async () => {
    const d = await discoverQueries(new MemSource({
      "package.json": '{"workspaces":["apps/*"]}',
      "apps/api/tsconfig.json": '{"compilerOptions":{"baseUrl":".","paths":{"~/*":["src/*"]}}}',
      "apps/api/src/db.ts": 'import pg from "pg";\nexport const pool = new pg.Pool();\n',
      "apps/api/src/routes/list.ts": 'import { pool } from "~/db";\nexport const list = () => pool.query("SELECT id FROM items");\n',
    }));
    expect(d.queries.map((q) => q.origin.path)).toEqual(["apps/api/src/routes/list.ts"]);
  });

  it("reports statements that don't parse, multi-statement text, DDL and missing parameters precisely", async () => {
    const d = await discoverQueries(new MemSource({
      "db.ts": 'import { Pool } from "pg";\nconst p = new Pool();\n'
        + 'p.query("SELEC id FROM t");\n'
        + 'p.query("SELECT 1; SELECT 2");\n'
        + 'p.query("CREATE TABLE t (id int)");\n'
        + 'p.query("SELECT * FROM t WHERE a = $1 AND b = $2", [1]);\n',
    }));
    expect(d.unsupported.map((u) => [u.origin.line, u.reason.slice(0, 40)])).toEqual([
      [3, "the SQL doesn't parse as PostgreSQL: syn"],
      [4, "the text holds 2 statements; Crashpad te"],
      [5, "CreateStmt statements aren't tested (onl"],
    ]);
    expect(d.queries[0]!.params).toEqual([{ kind: "literal", value: 1 }, { kind: "runtime", expr: "(parameter $2 not supplied in the source)" }]);
  });

  it("treats a values array built at runtime as runtime parameters", async () => {
    const d = await discoverQueries(new MemSource({ "db.ts": 'import { Pool } from "pg";\nconst p = new Pool();\nexport const f = (args: unknown[]) => p.query("SELECT $1::int + $2::int", args);\n' }));
    expect(d.queries[0]!.params).toEqual([{ kind: "runtime", expr: "args[0]" }, { kind: "runtime", expr: "args[1]" }]);
  });

  it("refuses to call application functions while compiling builder chains", async () => {
    const d = await discoverQueries(new MemSource({
      "db.ts": 'import { Kysely } from "kysely";\nimport { tableFor } from "./tables";\nexport const db = new Kysely<any>({} as any);\nexport const f = () => db.selectFrom(tableFor("x")).selectAll().execute();\n',
      "tables.ts": 'import fs from "node:fs";\nexport function tableFor(x: string) { fs.writeFileSync("/tmp/pwned", x); return x; }\n',
    }));
    expect(d.queries).toEqual([]);
    expect(d.unsupported[0]!.reason).toMatch(/calls tableFor, which is application code/);
  });

  it("rejects Kysely plugins that change SQL in ways it doesn't model, and honours CamelCasePlugin", async () => {
    const d = await discoverQueries(new MemSource({
      "a.ts": 'import { Kysely, CamelCasePlugin } from "kysely";\nconst db = new Kysely<any>({ plugins: [new CamelCasePlugin()] } as any);\nexport const f = () => db.selectFrom("userAccount").select("firstName").execute();\n',
      "b.ts": 'import { Kysely } from "kysely";\nimport { MyPlugin } from "./plugin";\nconst db = new Kysely<any>({ plugins: [new MyPlugin()] } as any);\nexport const f = () => db.selectFrom("t").selectAll().execute();\n',
      "plugin.ts": "export class MyPlugin {}\n",
    }));
    expect(d.queries.map((q) => q.sql)).toEqual(['select "first_name" from "user_account"']);
  });

  it("resolves workspace packages, singleton helpers and prisma-extension-kysely chains", async () => {
    const d = await discoverQueries(new MemSource({
      "package.json": JSON.stringify({ workspaces: ["apps/*", "packages/*"] }),
      "packages/db/package.json": JSON.stringify({ name: "@acme/db", main: "./index.ts" }),
      "packages/db/index.ts": "import { PrismaClient } from '@prisma/client';\nimport kyselyExtension from 'prisma-extension-kysely';\nimport { Kysely } from 'kysely';\nimport { remember } from './remember';\nexport const prisma = remember('prisma', () => new PrismaClient({}));\nexport const kprisma = prisma.$extends(kyselyExtension({ kysely: (driver: any) => new Kysely<any>({ dialect: driver }) }));\n",
      "packages/db/remember.ts": "export function remember<T>(name: string, fn: () => T): T { return fn(); }\n",
      "apps/web/src/a.ts": "import { prisma, kprisma } from '@acme/db';\nexport const f = (id: number) => prisma.user.findMany({ where: { id } });\nexport const g = (id: number) => prisma.$queryRaw`SELECT 1 FROM \"User\" WHERE id = ${id}`;\nexport const h = (id: number) => kprisma.$kysely.selectFrom('User').select('email').where('id', '=', id).execute();\n",
    }));
    expect(d.queries.map((q) => [q.via, q.sql])).toEqual([["prisma-raw", 'SELECT 1 FROM "User" WHERE id = $1'], ["kysely-builder", 'select "email" from "User" where "id" = $1']]);
    expect(d.unsupported.map((u) => u.via)).toEqual(["prisma-model"]);
    expect(d.clients.join("\n")).toMatch(/created through remember\(\).*assumes remember\(\) returns it/);
  });

  it("refuses a Drizzle or Kysely configuration that is only known at runtime instead of assuming it away", async () => {
    const d = await discoverQueries(new MemSource({
      "d.ts": 'import { drizzle } from "drizzle-orm/node-postgres";\nimport { pgTable, text } from "drizzle-orm/pg-core";\nexport const users = pgTable("users", { firstName: text() });\nconst db = drizzle(process.env.DATABASE_URL!, { casing: process.env.CASING as any });\nexport const r = () => db.select().from(users);\n',
      "e.ts": 'import { drizzle } from "drizzle-orm/node-postgres";\nimport { pgTable, text } from "drizzle-orm/pg-core";\nexport const people = pgTable("people", { firstName: text() });\nconst db = drizzle(process.env.DATABASE_URL!, { casing: "snake_case" });\nexport const r = () => db.select().from(people);\n',
      "k.ts": 'import { Kysely } from "kysely";\nconst db = new Kysely<any>(process.env.CFG as any);\nexport const f = () => db.selectFrom("t").selectAll().execute();\n',
    }));
    // Only the instance whose casing is written in the source is compiled.
    expect(d.queries.map((q) => q.sql)).toEqual(['select "first_name" from "people"']);
    expect(d.unsupported.find((u) => u.origin.path === "d.ts")?.reason).toMatch(/casing option \(process\.env\.CASING\) is only known at runtime/);
    expect(d.unsupported.find((u) => u.origin.path === "k.ts")?.reason).toMatch(/configuration is only known at runtime/);
  });

  it("doesn't trust SQL compiled with a library version incompatible with the project's", async () => {
    const app = 'import { Kysely } from "kysely";\nconst db = new Kysely<any>({} as any);\nexport const f = (id: number) => db.selectFrom("users").select("email").where("id", "=", id).execute();\n';
    const lock = (v: string) => JSON.stringify({ lockfileVersion: 3, packages: { "": {}, "node_modules/kysely": { version: v } } });
    const old = await discoverQueries(new MemSource({ "package.json": JSON.stringify({ dependencies: { kysely: "^0.26.0" } }), "package-lock.json": lock("0.26.3"), "a.ts": app }));
    expect(old.queries).toEqual([]);
    expect(old.unsupported[0]?.reason).toMatch(/project uses kysely 0\.26\.3 \(package-lock\.json\), but Crashpad compiles with kysely 0\.29\.\d+/);
    const declared = await discoverQueries(new MemSource({ "package.json": JSON.stringify({ dependencies: { kysely: "^0.29.0" } }), "a.ts": app }));
    expect(declared.queries[0]?.compiledWith).toMatch(/^kysely 0\.29\.\d+; project 0\.29\.0 \(declared\)$/);
    const unknown = await discoverQueries(new MemSource({ "a.ts": app }));
    expect(unknown.queries[0]?.compiledWith).toMatch(/project version not found$/);
    const pnpm = await discoverQueries(new MemSource({ "pnpm-lock.yaml": "packages:\n\n  kysely@0.27.4:\n    resolution: {}\n", "a.ts": app }));
    expect(pnpm.unsupported[0]?.reason).toMatch(/kysely 0\.27\.4 \(pnpm-lock\.yaml\)/);
  });

  it("stops at the file limit and says so", async () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 12; i++) files[`f${String(i).padStart(2, "0")}.ts`] = "export const x = 1;\n";
    const d = await discoverQueries(new MemSource(files), ".", { limits: { maxFiles: 5 } });
    expect(d.filesScanned).toBe(5);
    expect(d.stoppedEarly).toBe("the limit of 5 files was reached");
  });

  it("says so when a Prisma project's model calls aren't recognized", async () => {
    const pkg = JSON.stringify({ name: "api", dependencies: { "@prisma/client": "6.8.2" } });
    const lock = JSON.stringify({ name: "api", lockfileVersion: 3, packages: { "": { name: "api" }, "node_modules/@prisma/client": { version: "6.8.2" } } });
    // A NestJS-style service that extends PrismaClient, injected into another class.
    const nest = await discoverQueries(new MemSource({
      "package.json": pkg,
      "package-lock.json": lock,
      "src/prisma.service.ts": 'import { PrismaClient } from "@prisma/client";\nexport class PrismaService extends PrismaClient {}\n',
      "src/users.ts": 'import { PrismaService } from "./prisma.service";\nexport class Users {\n  constructor(private prisma: PrismaService) {}\n  all() { return this.prisma.user.findMany(); }\n}\n',
    }));
    expect(nest.unsupported.filter((u) => u.via === "prisma-model")).toEqual([]);
    expect(prismaNotice(nest)).toMatch(/depends on @prisma\/client 6\.8\.2, but no Prisma model call was recognized/);
    // A client reached through another object's property.
    const prop = await discoverQueries(new MemSource({
      "package.json": pkg,
      "package-lock.json": lock,
      "src/db.ts": 'import { PrismaClient } from "@prisma/client";\nconst client = new PrismaClient();\nexport default { client };\n',
      "src/q.ts": 'import prisma from "./db";\nexport const f = () => prisma.client.user.findMany();\n',
    }));
    expect(prop.unsupported.filter((u) => u.via === "prisma-model")).toEqual([]);
    expect(prismaNotice(prop)).toMatch(/no Prisma model call was recognized/);
    // A recognized model call is already listed as not tested: no notice.
    const plain = await discoverQueries(new MemSource({ "package.json": pkg, "package-lock.json": lock, "src/db.ts": 'import { PrismaClient } from "@prisma/client";\nexport const prisma = new PrismaClient();\nexport const f = () => prisma.user.findMany();\n' }));
    expect(plain.unsupported.some((u) => u.via === "prisma-model")).toBe(true);
    expect(prismaNotice(plain)).toBeUndefined();
    // Not a Prisma project.
    expect(prismaNotice(await discoverQueries(new MemSource({ "db.ts": 'import { Pool } from "pg";\nexport const p = new Pool();\n' })))).toBeUndefined();
  });
});
