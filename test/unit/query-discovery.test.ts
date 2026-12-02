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
    // Prisma model calls are reconstructed (Prisma's engine builds their SQL when they run).
    expect(d.prismaCalls?.find((c) => c.origin.path === "src/prisma.ts" && c.origin.line === 9)).toMatchObject({ model: "membership", action: "findMany", category: "read", args: { where: { orgId: { $crashpad: "runtime", expr: "orgId" } } } });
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
    expect(d.unsupported).toEqual([]);
    expect(d.prismaCalls?.map((c) => c.key)).toEqual(['user.findMany:{"where":{"id":{"runtime":"id"}}}']);
    expect(d.prisma).toMatchObject({ schemaPath: null, schemaProblem: expect.stringMatching(/no Prisma schema/) });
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

  it("says so when a Prisma project's model calls aren't recognized (#18), now that injected and object-property clients are followed", async () => {
    const pkg = JSON.stringify({ name: "api", dependencies: { "@prisma/client": "6.8.2" } });
    const lock = JSON.stringify({ name: "api", lockfileVersion: 3, packages: { "": { name: "api" }, "node_modules/@prisma/client": { version: "6.8.2" } } });
    // A NestJS-style service that extends PrismaClient, and a client held in an exported object: both recognized now, so no notice.
    const nest = await discoverQueries(new MemSource({
      "package.json": pkg,
      "package-lock.json": lock,
      "src/prisma.service.ts": 'import { PrismaClient } from "@prisma/client";\nexport class PrismaService extends PrismaClient {}\n',
      "src/users.ts": 'import { PrismaService } from "./prisma.service";\nexport class Users {\n  constructor(private prisma: PrismaService) {}\n  all() { return this.prisma.user.findMany(); }\n}\n',
    }));
    expect(nest.prismaCalls!.length).toBe(1);
    expect(prismaNotice(nest)).toBeUndefined();
    // A client kept only in a runtime cache: not recognized, so the notice says so.
    const cached = await discoverQueries(new MemSource({ "package.json": pkg, "package-lock.json": lock, "src/q.ts": 'const prisma = (globalThis as any).prisma;\nexport const f = () => prisma.user.findMany();\n' }));
    expect(prismaNotice(cached)).toMatch(/no Prisma model call was recognized/);
    // Not a Prisma project.
    expect(prismaNotice(await discoverQueries(new MemSource({ "db.ts": 'import { Pool } from "pg";\nexport const p = new Pool();\n' })))).toBeUndefined();
  });
});

describe("Prisma model calls: reconstruction", () => {
  const discover = (files: Record<string, string>) => discoverQueries(new MemSource({ "package.json": "{}", ...files }));
  const client = 'import { PrismaClient, Role } from "@prisma/client";\nexport const prisma = new PrismaClient();\n';

  it("keeps literals, marks runtime values, and treats application calls in value positions as runtime values", async () => {
    const d = await discover({
      "db.ts": client,
      "a.ts": 'import { prisma } from "./db";\nimport { nanoid } from "nanoid";\nexport const f = (id: string, n: bigint) => prisma.user.update({ where: { id }, data: { token: nanoid(), role: Role.ADMIN, big: 5n, n } });\n',
    });
    const c = d.prismaCalls![0]!;
    expect(c).toMatchObject({ model: "user", action: "update", category: "write", inTransactionCallback: false });
    expect(c.args).toEqual({ where: { id: { $crashpad: "runtime", n: 0, expr: "id" } }, data: { token: { $crashpad: "runtime", n: 1, expr: "nanoid()" }, role: { $crashpad: "runtime", n: 2, expr: "Role.ADMIN" }, big: { $crashpad: "bigint", v: "5" }, n: { $crashpad: "runtime", n: 3, expr: "n" } } });
  });

  it("marks calls inside an interactive $transaction callback", async () => {
    const d = await discover({ "db.ts": client, "a.ts": 'import { prisma } from "./db";\nexport const f = (id: number) => prisma.$transaction(async (tx) => tx.post.deleteMany({ where: { authorId: id } }));\n' });
    expect(d.prismaCalls![0]).toMatchObject({ model: "post", action: "deleteMany", inTransactionCallback: true });
  });

  it("refuses arguments whose shape is decided at runtime", async () => {
    const d = await discover({
      "db.ts": client,
      "a.ts": 'import { prisma } from "./db";\nexport const a = (f: boolean, w: object) => prisma.user.findMany({ where: f ? { id: 1 } : { id: 2 } });\nexport const b = (w: object) => prisma.user.findMany({ where: { ...w } });\nexport const c = (m: string) => (prisma as any)[m].findMany();\n',
    });
    // f ? {…} : {…} is run as two variants (see the variants test); spreading an unknown object isn't.
    expect(d.prismaCalls!.map((c) => c.variant?.index)).toEqual([1, 2]);
    expect(d.unsupported.map((u) => u.reason)).toEqual([expect.stringMatching(/spreads w/)]);
  });

  it("doesn't take a variable mutated in place for its initial value", async () => {
    const d = await discover({ "db.ts": client, "a.ts": 'import { prisma } from "./db";\nexport const f = (t: number) => {\n  const where: any = {};\n  where.teamId = t;\n  return prisma.doc.findMany({ where });\n};\n' });
    // `where` is only known at runtime; it is never sent as {}.
    expect(d.prismaCalls![0]!.args).toEqual({ where: { $crashpad: "runtime", n: 0, expr: "where" } });
  });

  it("doesn't run model calls on a client whose extensions or options change them", async () => {
    const d = await discover({
      "db.ts": 'import { PrismaClient } from "@prisma/client";\nimport { withAccelerate } from "@prisma/extension-accelerate";\nexport const prisma = new PrismaClient();\nexport const q = prisma.$extends({ query: { $allModels: { async $allOperations({ args, query }) { return query(args); } } } });\nexport const r = prisma.$extends({ result: { user: { full: { needs: {}, compute: () => 1 } } } });\nexport const acc = prisma.$extends(withAccelerate());\nexport const plain = prisma.$extends({ client: { $hello: () => 1 } });\nexport const omitting = new PrismaClient({ omit: { user: { password: true } } });\n',
      "a.ts": 'import { q, r, acc, plain, omitting } from "./db";\nexport const a = () => q.user.findMany();\nexport const b = () => r.user.findMany();\nexport const c = () => acc.user.findMany();\nexport const d = () => plain.user.findMany();\nexport const e = () => omitting.user.findMany();\n',
    });
    // A static global omit is applied to Crashpad's client too, so that client's calls run.
    expect(d.prismaCalls!.map((c) => c.origin.line)).toEqual([5, 6]);
    expect(d.prismaCalls!.find((c) => c.origin.line === 6)?.omit).toEqual({ user: { password: true } });
    const why = (line: number) => d.unsupported.find((u) => u.origin.path === "a.ts" && u.origin.line === line)?.reason;
    expect(why(2)).toMatch(/query component/);
    expect(why(3)).toMatch(/result component/);
    expect(why(4)).toMatch(/can.t see which model calls it changes/);
  });

  it("applies $use middleware to every model call, unless the helper that installs it is never called", async () => {
    const helper = 'import type { PrismaClient } from "@prisma/client";\nexport function addMiddleware(p: PrismaClient) {\n  p.$use(async (params, next) => next(params));\n}\n';
    const unused = await discover({ "db.ts": client, "mw.ts": helper, "a.ts": 'import { prisma } from "./db";\nexport const a = () => prisma.user.findMany();\n' });
    expect(unused.prismaCalls!.length).toBe(1);
    expect(unused.clients.join("\n")).toMatch(/addMiddleware\(\) .* is never called/);
    const used = await discover({ "db.ts": `${client}import { addMiddleware } from "./mw";\naddMiddleware(prisma);\n`, "mw.ts": helper, "a.ts": 'import { prisma } from "./db";\nexport const a = () => prisma.user.findMany();\n' });
    expect(used.prismaCalls).toEqual([]);
    expect(used.unsupported[0]?.reason).toMatch(/middleware \(\$use at mw.ts:3\)/);
    const direct = await discover({ "db.ts": `${client}prisma.$use(async (params, next) => next(params));\n`, "a.ts": 'import { prisma } from "./db";\nexport const a = () => prisma.user.findMany();\n' });
    expect(direct.prismaCalls).toEqual([]);
  });

  it("says so when a Prisma project's model calls weren't recognized or its Prisma version isn't supported", async () => {
    const pkg = (v: string) => JSON.stringify({ name: "api", dependencies: { "@prisma/client": v } });
    const lock = (v: string) => JSON.stringify({ name: "api", lockfileVersion: 3, packages: { "": { name: "api" }, "node_modules/@prisma/client": { version: v } } });
    // A client kept only in a runtime cache, with no initializer Crashpad can see.
    const cached = {
      "prisma/schema.prisma": 'datasource db {\n  provider = "postgresql"\n  url = env("DATABASE_URL")\n}\nmodel User {\n  id Int @id\n}\n',
      "src/users.ts": 'const prisma = (globalThis as any).prisma;\nexport const all = () => prisma.user.findMany();\n',
    };
    const d6 = await discover({ ...cached, "package.json": pkg("6.8.2"), "package-lock.json": lock("6.8.2") });
    expect(d6.prismaCalls ?? []).toEqual([]);
    expect(prismaNotice(d6)).toMatch(/depends on @prisma\/client 6\.8\.2, but no Prisma model call was recognized/);
    expect(prismaNotice(d6)).not.toMatch(/aren't tested: Prisma/);
    const d8 = await discover({ ...cached, "package.json": pkg("8.0.0"), "package-lock.json": lock("8.0.0") });
    expect(prismaNotice(d8)).toMatch(/aren't tested: Prisma 8\.0\.0: Prisma 8 and later/);
    // Not a Prisma project: nothing to say.
    expect(prismaNotice(await discover({ "db.ts": 'import { Pool } from "pg";\nexport const p = new Pool();\n' }))).toBeUndefined();
  });

  it("treats a plain PostgreSQL driver adapter as a connection option, and blocks one that changes queries", async () => {
    const mk = (db: string) => discover({ "db.ts": db, "a.ts": 'import { prisma } from "./db";\nexport const a = () => prisma.user.findMany();\n' });
    const head = 'import { PrismaClient } from "@prisma/client";\nimport { PrismaPg } from "@prisma/adapter-pg";\n';
    const inline = await mk(`${head}export const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL, idleTimeoutMillis: 60_000 }) });\n`);
    expect(inline.prismaCalls!.length).toBe(1);
    const viaConst = await mk(`${head}const adapter = new PrismaPg({ connectionString: process.env.DATABASE_URL });\nexport const prisma = new PrismaClient({ adapter });\n`);
    expect(viaConst.prismaCalls!.length).toBe(1);
    // A literal schema other than public changes the tables the SQL names.
    const literal = await mk(`${head}const a = new PrismaPg({ connectionString: process.env.DATABASE_URL }, { schema: "analytics" });\nexport const prisma = new PrismaClient({ adapter: a });\n`);
    expect(literal.prismaCalls).toEqual([]);
    expect(literal.unsupported[0]?.reason).toMatch(/sets the database schema to "analytics"/);
    // A schema configured at runtime (?schema= in the URL) is a deployment setting, like the URL; noted.
    const runtime = await mk(`${head}import pg from "pg";\nconst pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });\nconst a = new PrismaPg(pool, { schema: getSchema() });\nexport const prisma = new PrismaClient({ adapter: a, transactionOptions: { timeout: 10000 } });\n`);
    expect(runtime.prismaCalls!.length).toBe(1);
    expect(runtime.clients.join("\n")).toMatch(/schema comes from runtime configuration \(getSchema\(\)\)/);
    // Options Crashpad can't read block the client instead of passing as harmless.
    const opaque = await mk(`${head}export const prisma = new PrismaClient(makeOptions());\n`);
    expect(opaque.unsupported[0]?.reason).toMatch(/options Crashpad can't read/);
    const other = await mk(`${head}import { PrismaD1 } from "@prisma/adapter-d1";\nexport const prisma = new PrismaClient({ adapter: new PrismaD1(env.DB) });\n`);
    expect(other.unsupported[0]?.reason).toMatch(/PrismaD1, which Crashpad doesn't recognize as a PostgreSQL adapter/);
    const unknown = await mk(`${head}export const prisma = new PrismaClient({ adapter: makeAdapter() });\n`);
    expect(unknown.unsupported[0]?.reason).toMatch(/can't be identified as a PostgreSQL adapter/);
  });

  it("follows a client returned by a project function and held in an exported object (prisma.client.<model>)", async () => {
    const d = await discover({
      "src/lib/prisma.ts": [
        'import { PrismaPg } from "@prisma/adapter-pg";',
        'import { readReplicas } from "@prisma/extension-read-replicas";',
        'import { PrismaClient } from "@/generated/prisma/client";',
        "function getClient() {",
        "  const baseAdapter = new PrismaPg({ connectionString: process.env.DATABASE_URL }, { schema: getSchema() });",
        "  const baseClient = new PrismaClient({ adapter: baseAdapter, errorFormat: 'pretty' });",
        "  if (!process.env.DATABASE_REPLICA_URL) return baseClient;",
        "  const replicaClient = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_REPLICA_URL }) });",
        "  const extended = baseClient.$extends(readReplicas({ replicas: [replicaClient] }));",
        "  return extended;",
        "}",
        "const client = ((globalThis as any).prisma || getClient()) as ReturnType<typeof getClient>;",
        "async function transaction(input: any) { return client.$transaction(input); }",
        "export default { client, transaction };",
        "",
      ].join("\n"),
      "src/queries/user.ts": 'import prisma from "@/lib/prisma";\nexport const one = (id: string) => prisma.client.user.findUnique({ where: { id } });\n',
      "tsconfig.json": JSON.stringify({ compilerOptions: { baseUrl: ".", paths: { "@/*": ["src/*"] } } }),
    });
    expect(d.prismaCalls!.map((c) => [c.origin.path, c.model, c.action])).toEqual([["src/queries/user.ts", "user", "findUnique"]]);
    expect(d.clients.join("\n")).toMatch(/returned by getClient\(\)/);
    expect(d.clients.join("\n")).toMatch(/extension-read-replicas.*replication lag isn't modeled/);
    // getClient() returns the base client or the replica-extended one: the call is marked as possibly routed.
    expect(d.prismaCalls![0]!.readReplicas).toBe(true);
  });

  it("follows a client injected as a class that extends PrismaClient (NestJS), and blocks one injected as PrismaClient itself", async () => {
    const service = [
      'import { PrismaClient } from "src/generated/prisma/client";',
      'import { PrismaPg } from "@prisma/adapter-pg";',
      'import pg from "pg";',
      "export class PrismaService extends PrismaClient {",
      "  constructor() {",
      "    const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 20 });",
      "    const adapter = new PrismaPg(pool, { schema: parsed.schema });",
      "    super({ adapter, transactionOptions: { maxWait: 5000, timeout: 10000 } });",
      "  }",
      "}",
      "",
    ].join("\n");
    const d = await discover({
      "src/prisma/prisma.service.ts": service,
      "src/user/user.service.ts": 'import { PrismaService } from "../prisma/prisma.service";\nexport class UserService {\n  constructor(private readonly prisma: PrismaService) {}\n  find(uid: string) { return this.prisma.user.findUnique({ where: { uid } }); }\n}\n',
      "src/team/team.service.ts": 'import { PrismaClient } from "@prisma/client";\nexport class TeamService {\n  constructor(private readonly prisma: PrismaClient) {}\n  all() { return this.prisma.team.findMany(); }\n}\n',
      "src/audit.ts": 'import { PrismaClient } from "@prisma/client";\nexport class Audit {\n  private db = new PrismaClient();\n  log() { return this.db.auditLog.count(); }\n}\n',
    });
    expect(d.prismaCalls!.map((c) => [c.origin.path, c.model]).sort()).toEqual([["src/audit.ts", "auditLog"], ["src/user/user.service.ts", "user"]]);
    expect(d.clients.join("\n")).toMatch(/PrismaService .* injected into 1 class\(es\) \(UserService\); Crashpad assumes the injector constructs PrismaService itself/);
    expect(d.clients.join("\n")).toMatch(/schema comes from runtime configuration \(parsed\.schema\)/);
    expect(d.unsupported.find((u) => u.origin.path === "src/team/team.service.ts")?.reason).toMatch(/provided by dependency injection as PrismaClient/);
  });

  it("follows client options and adapters built by project helpers, and keeps a static global omit", async () => {
    const d = await discover({
      "db/prisma-adapter.ts": [
        'import { PrismaPg } from "@prisma/adapter-pg";',
        'import { Pool } from "pg";',
        "class InstrumentedPool extends Pool {}",
        "export const createPrismaPgAdapter = (databaseUrl = process.env.DATABASE_URL) => {",
        "  const parsedUrl = new URL(databaseUrl);",
        '  const schema = parsedUrl.searchParams.get("schema") ?? undefined;',
        "  const pool = new InstrumentedPool({ connectionString: databaseUrl, max: 10 });",
        "  return {",
        "    adapter: new PrismaPg(pool, { ...(schema !== undefined && { schema }), disposeExternalPool: true, onPoolError: (e) => log(e) }),",
        "    poolAcquireTimeoutMillis: 5000,",
        "  };",
        "};",
        "",
      ].join("\n"),
      "db/client-options.ts": [
        'import { createPrismaPgAdapter } from "./prisma-adapter";',
        "export const PRISMA_GLOBAL_OMIT = { response: { ingestFlags: true, notShown: true } } as const;",
        "export const createAppPrismaClientOptions = (databaseUrl?: string) => {",
        "  const { adapter, poolAcquireTimeoutMillis } = createPrismaPgAdapter(databaseUrl);",
        "  return { adapter, omit: PRISMA_GLOBAL_OMIT, transactionOptions: { maxWait: poolAcquireTimeoutMillis, timeout: 20000 } };",
        "};",
        "",
      ].join("\n"),
      "db/client.ts": [
        'import { PrismaClient } from "@prisma/client";',
        'import { createAppPrismaClientOptions } from "./client-options";',
        'const make = () => new PrismaClient({ ...createAppPrismaClientOptions(), ...(process.env.DEBUG === "1" && { log: ["query"] }) });',
        "export const prisma = (globalThis as any).prisma ?? make();",
        "",
      ].join("\n"),
      "a.ts": 'import { prisma } from "./db/client";\nexport const a = (id: string) => prisma.response.findUnique({ where: { id } });\n',
    });
    expect(d.prismaCalls!.length).toBe(1);
    expect(d.prismaCalls![0]!.omit).toEqual({ response: { ingestFlags: true, notShown: true } });
    expect(d.clients.join("\n")).toMatch(/global omit .* is applied to Crashpad's client too/);
    expect(d.clients.join("\n")).toMatch(/schema comes from runtime configuration/);
  });

  it("blocks only the calls an extension's query or result component names", async () => {
    const d = await discover({
      "ext/locked.ts": 'import { Prisma } from "@prisma/client";\nexport function excludeLockedUsersExtension() {\n  return Prisma.defineExtension({ query: { user: { async findUnique({ args, query }) { return query(args); }, async findMany({ args, query }) { return query(args); } } } });\n}\n',
      "ext/guard.ts": 'import { Prisma } from "@prisma/client";\nexport const guard = () => Prisma.defineExtension({ query: { $allModels: { async deleteMany({ args, query }) { return query(args); } } } });\n',
      "db.ts": 'import { PrismaClient } from "@prisma/client";\nimport { excludeLockedUsersExtension } from "./ext/locked";\nimport { guard } from "./ext/guard";\nconst base = new PrismaClient();\nexport const prisma = base.$extends(excludeLockedUsersExtension()).$extends(guard()) as unknown as PrismaClient;\nexport const opaque = base.$extends(Prisma.defineExtension((client) => client.$extends({})));\n',
      "a.ts": 'import { prisma, opaque } from "./db";\nexport const a = () => prisma.user.findMany();\nexport const b = (id: number) => prisma.user.update({ where: { id }, data: { name: "x" } });\nexport const c = () => prisma.booking.findMany();\nexport const e = () => prisma.booking.deleteMany();\nexport const f = () => opaque.booking.findMany();\n',
    });
    const why = (line: number) => d.unsupported.find((u) => u.origin.path === "a.ts" && u.origin.line === line)?.reason;
    const dump = JSON.stringify({ calls: d.prismaCalls?.map((c) => c.origin), u: d.unsupported.map((u) => [u.origin.path, u.origin.line, u.reason]), clients: d.clients }, null, 1);
    expect(d.prismaCalls!.map((c) => c.origin.line).sort(), dump).toEqual([3, 4]);
    expect(why(2)).toMatch(/query component \(ext\/locked.ts:3\) rewrites user.findMany/);
    expect(why(5)).toMatch(/query component \(ext\/guard.ts:2\) rewrites booking.deleteMany/);
    expect(why(6)).toMatch(/can't see which model calls it changes/);
    expect(d.clients.join("\n")).toMatch(/changes user.\{findUnique, findMany\}: those calls aren't run; the client's other calls are/);
  });

  it("runs each argument shape a call can take at runtime as a variant, up to a limit", async () => {
    const d = await discover({
      "db.ts": 'import { PrismaClient } from "@prisma/client";\nexport const prisma = new PrismaClient();\n',
      "a.ts": [
        'import { prisma } from "./db";',
        "export const a = (flag: boolean, e: string) => prisma.user.findMany({ where: flag ? { email: e } : { role: \"ADMIN\" } });",
        "export const b = (admin: boolean, id: number) => prisma.user.findMany({ where: { id, ...(admin && { role: \"ADMIN\" }) } });",
        "export const c = (x: boolean, y: boolean) => prisma.user.findMany({ where: x ? { a: 1 } : { b: 2 }, orderBy: y ? { a: \"asc\" } : { b: \"desc\" } });",
        "export const e = (p: boolean, q: boolean, r: boolean, s: boolean) => prisma.user.findMany({ where: { ...(p && { a: 1 }), ...(q && { b: 1 }), ...(r && { c: 1 }), ...(s && { d: 1 }) } });",
        "export const f = (flag: boolean) => prisma.user.findMany({ where: { name: flag ? \"x\" : \"y\" } });",
        "",
      ].join("\n"),
    });
    const at = (line: number) => d.prismaCalls!.filter((c) => c.origin.line === line);
    expect(at(2).map((c) => c.args)).toEqual([{ where: { email: { $crashpad: "runtime", n: 0, expr: "e" } } }, { where: { role: "ADMIN" } }]);
    expect(at(2).map((c) => c.variant?.choices)).toEqual(["flag ? … : … → first branch", "flag ? … : … → second branch"]);
    expect(at(3).map((c) => Object.keys((c.args as any).where).sort()), JSON.stringify(d.unsupported.filter((u) => u.origin.line === 3))).toEqual([["id", "role"], ["id"]]);
    expect(at(4).length).toBe(4);
    expect(at(4).every((c) => c.variant?.of === 4)).toBe(true);
    // 16 combinations: over the limit, so not run, with the reason.
    expect(at(5)).toEqual([]);
    expect(d.unsupported.find((u) => u.origin.line === 5)?.reason).toMatch(/more than 8 combinations/);
    // A choice between plain values is one call with a runtime value, as before.
    expect(at(6).length).toBe(1);
    expect(at(6)[0]!.variant).toBeUndefined();
  });

  it("reconstructs helper-built arguments once per direct caller, within limits", async () => {
    const d = await discover({
      "db.ts": 'import { PrismaClient } from "@prisma/client";\nexport const prisma = new PrismaClient();\n',
      "users.ts": [
        'import { prisma } from "./db";',
        "async function findUser(criteria: any, options: any = {}) {",
        "  const { showDeleted = false } = options;",
        "  return prisma.user.findUnique({ ...criteria, where: { ...criteria.where, ...(showDeleted ? {} : { deletedAt: null }) }, select: { id: true } });",
        "}",
        "export async function getUser(userId: string) {",
        "  return findUser({ where: { id: userId } });",
        "}",
        "export async function getUserByName(username: string) {",
        "  return findUser({ where: { username } }, { showDeleted: true });",
        "}",
        "export const findDocs = async ({ where }: { where: any }) => prisma.document.findMany({ where });",
        "export const docsOfTeam = (teamId: number) => findDocs({ where: { teamId } });",
        "export const docsOf = (w: any) => findDocs({ where: w });",
        "const many = (where: any) => prisma.team.findMany({ where });",
        "export const t1 = () => many({ a: 1 });",
        "export const t2 = () => many({ b: 1 });",
        "export const t3 = () => many({ c: 1 });",
        "export const t4 = () => many({ d: 1 });",
        "export const t5 = () => many({ e: 1 });",
        "export const t6 = () => many({ f: 1 });",
        "",
      ].join("\n"),
    });
    const at = (line: number) => d.prismaCalls!.filter((c) => c.origin.path === "users.ts" && c.origin.line === line);
    // findUser: 2 callers, and the derived local showDeleted is still a runtime choice: 2 × 2 variants.
    const fu = at(4);
    expect(fu.length).toBe(4);
    expect(fu.map((c) => (c.args as any).where.id ?? (c.args as any).where.username).every((v) => v?.$crashpad === "runtime")).toBe(true);
    expect(fu.map((c) => c.variant?.choices).join(" | ")).toMatch(/arguments from the call of findUser\(\) at users.ts:7.*arguments from the call of findUser\(\) at users.ts:10/);
    // findDocs: the caller passing a literal filter gives a call; the one passing a runtime object doesn't.
    const fd = at(12);
    expect(fd.map((c) => Object.keys((c.args as any).where))).toEqual([["teamId"]]);
    expect(fd[0]!.variant?.choices).toMatch(/findDocs\(\) at users.ts:13/);
    // many: six callers, over the limit, so not specialized: one call whose whole where is a runtime value (the runner reports it can't choose inputs).
    expect(at(15).length).toBe(1);
    expect((at(15)[0]!.args as any).where.$crashpad).toBe("runtime");
    expect(at(15)[0]!.variant).toBeUndefined();
  });

  it("follows tsconfig inheritance: aliases from tsconfig.base.json and extends chains (Nx layout)", async () => {
    const d = await discover({
      "tsconfig.base.json": JSON.stringify({ compilerOptions: { baseUrl: ".", paths: { "@acme/api/*": ["./apps/api/src/*"] } } }),
      "apps/api/tsconfig.json": '{ "extends": "../../tsconfig.base.json", /* comment */ "compilerOptions": { "strict": true } }',
      "apps/api/src/services/prisma/prisma.service.ts": 'import { PrismaClient } from "@prisma/client";\nexport class PrismaService extends PrismaClient {}\n',
      "apps/api/src/app/user/user.service.ts": 'import { PrismaService } from "@acme/api/services/prisma/prisma.service";\nexport class UserService {\n  constructor(private readonly prismaService: PrismaService) {}\n  all() { return this.prismaService.user.findMany(); }\n}\n',
    });
    expect(d.prismaCalls!.map((c) => [c.origin.path, c.model])).toEqual([["apps/api/src/app/user/user.service.ts", "user"]]);
  });

  // Known limitation (not tested as working): aliases form one list, not one per config, so when two configs map
  // the same alias to two existing files, the root's wins.
  it("resolves paths without baseUrl against the config that sets them", async () => {
    const d = await discover({
      "tsconfig.json": JSON.stringify({ compilerOptions: { paths: { "~db": ["./wrong/db.ts"] } } }),
      "packages/web/tsconfig.json": JSON.stringify({ extends: "../../tsconfig.json", compilerOptions: { paths: { "~db": ["./src/db.ts"] } } }),
      "packages/web/src/db.ts": 'import { PrismaClient } from "@prisma/client";\nexport const prisma = new PrismaClient();\n',
      "packages/web/src/q.ts": 'import { prisma } from "~db";\nexport const f = () => prisma.post.count();\n',
    });
    expect(d.prismaCalls!.map((c) => c.origin.path)).toEqual(["packages/web/src/q.ts"]);
  });

  it("records where each client's PrismaClient is imported from", async () => {
    const d = await discover({
      "src/a.ts": 'import { PrismaClient } from "@prisma/client";\nconst p = new PrismaClient();\nexport const f = () => p.user.count();\n',
      "src/b.ts": 'import { PrismaClient } from "../generated/prisma/client";\nconst p = new PrismaClient();\nexport const g = () => p.user.count();\n',
    });
    expect(Object.fromEntries(d.prismaCalls!.map((c) => [c.origin.path, c.clientImport]))).toEqual({ "src/a.ts": "@prisma/client", "src/b.ts": "generated/prisma/client" });
  });
});
