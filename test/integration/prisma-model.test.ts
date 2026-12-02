import fs from "node:fs";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { discoverer } from "../../src/discovery/index.ts";
import { GitSource } from "../../src/source.ts";
import { runSuite, type SuiteResult } from "../../src/suite/runner.ts";
import { renderSuiteMarkdown } from "../../src/suite/markdown.ts";
import { DB_URL, g, tempDir } from "../helpers/project.ts";

/**
 * Prisma model calls end to end: static reconstruction, a Prisma Client generated at the
 * project's exact version (from its lockfile) by Prisma's own CLI, and execution on REAL
 * PostgreSQL. Needs network access the first time (npm and Prisma's engine download).
 */

const PRISMA = "6.8.2";
const schema = (extraUser = "", postTitleMap = "post_title") => `
generator client {
  provider        = "prisma-client-js"
  previewFeatures = []
}
generator zod {
  provider = "zod-prisma-types"
}
datasource db {
  provider = "postgresql"
  url      = env("DATABASE_URL")
}
enum Role {
  USER
  ADMIN
}
model User {
  id        Int      @id @default(autoincrement())
  email     String   @unique
  role      Role     @default(USER)
  createdAt DateTime @default(now()) @map("created_at")
  posts     Post[]${extraUser}
  @@map("users")
}
model Post {
  id       Int    @id @default(autoincrement())
  title    String @map("${postTitleMap}")
  authorId Int    @map("author_id")
  author   User   @relation(fields: [authorId], references: [id])
  @@map("posts")
}
`;

const BASE_FILES: Record<string, string> = {
  "package.json": JSON.stringify({ name: "blog", private: true, dependencies: { "@prisma/client": PRISMA }, devDependencies: { prisma: PRISMA } }),
  "package-lock.json": JSON.stringify({ name: "blog", lockfileVersion: 3, packages: { "": { name: "blog" }, "node_modules/@prisma/client": { version: PRISMA }, "node_modules/prisma": { version: PRISMA } } }),
  "prisma/schema.prisma": schema(),
  "prisma/migrations/0001_init/migration.sql": `CREATE TYPE "Role" AS ENUM ('USER', 'ADMIN');
CREATE TABLE "users" ("id" SERIAL PRIMARY KEY, "email" TEXT NOT NULL, "role" "Role" NOT NULL DEFAULT 'USER', "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE UNIQUE INDEX "users_email_key" ON "users"("email");
CREATE TABLE "posts" ("id" SERIAL PRIMARY KEY, "post_title" TEXT NOT NULL, "author_id" INTEGER NOT NULL REFERENCES "users"("id"));
`,
  "src/db.ts": `import { PrismaClient } from "@prisma/client";\nexport const prisma = new PrismaClient();\nexport const audited = prisma.$extends({ query: { user: { async findMany({ args, query }) { return query(args); } } } });\n`,
  "src/users.ts": `import { Role } from "@prisma/client";
import { prisma, audited } from "./db";
export const byId = (userId: number) => prisma.user.findUnique({ where: { id: userId } });
export const admins = () => prisma.user.findMany({ where: { role: Role.ADMIN }, include: { posts: true } });
export const write = (title: string, authorId: number) => prisma.post.create({ data: { title, authorId } });
export const retitle = (id: number) => prisma.$transaction(async (tx) => { await tx.post.updateMany({ where: { authorId: id }, data: { title: "x" } }); });
export const either = (flag: boolean, a: string) => prisma.user.findMany({ where: flag ? { email: a } : { role: Role.USER } });
export const counted = (filter: object) => prisma.user.count({ where: filter });
export const first = (dir: "asc" | "desc") => prisma.user.findFirst({ select: { email: true }, orderBy: { email: dir } });
export const viaExtension = () => audited.user.findMany();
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
    deadlineMs: 240_000,
  });
}

const at = (r: SuiteResult, line: number) => r.report.database!.queries!.findings.find((f) => f.via === "prisma-model" && f.origin.path === "src/users.ts" && f.origin.line === line);
const unsupportedAt = (r: SuiteResult, line: number) => r.report.database!.queries!.unsupported.find((u) => u.via === "prisma-model" && u.origin.line === line);

beforeAll(() => {
  repo = tempDir("crashpad-prisma-");
  g(repo, "init", "-q", "-b", "main");
  for (const [f, c] of Object.entries(BASE_FILES)) {
    fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true });
    fs.writeFileSync(path.join(repo, f), c);
  }
  g(repo, "add", "-A");
  g(repo, "commit", "-q", "-m", "baseline");
  baseSha = g(repo, "rev-parse", "HEAD");
});

describe("Prisma model calls through Prisma's engine", () => {
  it("passes an additive change and shows the SQL, inputs and what wasn't run", async () => {
    const r = await check({ "prisma/schema.prisma": schema("\n  nickname  String?"), "prisma/migrations/0002_nick/migration.sql": 'ALTER TABLE "users" ADD COLUMN "nickname" TEXT;\n' }, "additive");
    const q = r.report.database!.queries!;
    const dump = JSON.stringify({ findings: q.findings.map((f) => [f.origin.line, f.status, f.message, f.notes, f.sql]), unsupported: q.unsupported.map((u) => [u.origin.line, u.reason]), prisma: q.prisma }, null, 1);
    expect(q.prisma?.baseline.version, dump).toBe(PRISMA);
    expect(q.prisma?.baseline.schemaNotes.join(" "), dump).toMatch(/generators not run: zod/);
    // findUnique with a runtime id: sampled from the generated data.
    expect(at(r, 3)?.status, dump).toBe("same");
    expect(at(r, 3)?.params[0]?.source).toBe("sampled-from-data");
    expect(at(r, 3)?.sql).toMatch(/FROM "public"\."users"/);
    // Relation loading: two statements from Prisma's engine; the enum member comes from the source.
    expect(at(r, 4)?.status, dump).toBe("same");
    expect(at(r, 4)?.sql.split(";\n").length).toBe(2);
    expect(at(r, 4)?.params[0]?.source).toBe("literal");
    // Write with a foreign key: the key is sampled from the referenced table; state is compared.
    expect(at(r, 5)?.status, dump).toBe("same");
    expect(at(r, 5)?.sql).toMatch(/INSERT INTO "public"\."posts"/);
    // Inside an interactive transaction callback: run on its own, and said so.
    expect(at(r, 6)?.status, dump).toBe("same");
    expect(at(r, 6)?.notes.join(" ")).toMatch(/interactive \$transaction callback/);
    // Not reconstructible / not typable / changed by an extension: visibly not run.
    // flag ? { email } : { role }: each shape the application can send is run as a variant.
    const v7 = r.report.database!.queries!.findings.filter((f) => f.via === "prisma-model" && f.origin.path === "src/users.ts" && f.origin.line === 7);
    expect(v7.map((f) => f.status), dump).toEqual(["same", "same"]);
    expect(v7.map((f) => f.notes.find((n) => /argument variant/.test(n))), dump).toEqual([expect.stringMatching(/variant 1 of 2 .*first branch/), expect.stringMatching(/variant 2 of 2 .*second branch/)]);
    expect(r.report.database!.queries!.prisma?.variants, dump).toEqual({ calls: 2, sites: 1 });
    expect(unsupportedAt(r, 8)?.reason, dump).toMatch(/whole filter only known at runtime|whole where argument/);
    expect(at(r, 9)?.params.find((p) => p.source === "default")?.basis, dump).toMatch(/direction/);
    expect(unsupportedAt(r, 10)?.reason, dump).toMatch(/query component/);
    if (process.env.CRASHPAD_TEST_DUMP) fs.writeFileSync(process.env.CRASHPAD_TEST_DUMP, JSON.stringify(q, null, 1));
    expect(r.report.exitCode, dump).toBe(0);
  }, 300_000);

  it("reports the baseline client failing on the migrated database (renamed column)", async () => {
    const r = await check({ "prisma/schema.prisma": schema("", "title"), "prisma/migrations/0002_rename/migration.sql": 'ALTER TABLE "posts" RENAME COLUMN "post_title" TO "title";\n' }, "rename");
    const q = r.report.database!.queries!;
    const dump = JSON.stringify(q.findings.map((f) => [f.origin.line, f.status, f.message]), null, 1);
    expect(at(r, 4)?.status, dump).toBe("regression");
    expect(at(r, 4)?.message, dump).toMatch(/P2022|post_title/);
    expect(at(r, 5)?.status, dump).toBe("regression");
    expect(at(r, 3)?.status, dump).toBe("same");
    expect(r.report.exitCode).toBe(1);
  }, 300_000);

  it("runs calls new in the candidate with the candidate client, and catches a schema the migrations don't match", async () => {
    const code = `${BASE_FILES["src/users.ts"]}export const nicknamed = () => prisma.user.findMany({ where: { nickname: { not: null } } });\n`;
    const ok = await check({ "src/users.ts": code, "prisma/schema.prisma": schema("\n  nickname  String?"), "prisma/migrations/0002_nick/migration.sql": 'ALTER TABLE "users" ADD COLUMN "nickname" TEXT;\n' }, "new-call");
    const f = ok.report.database!.queries!.findings.find((x) => x.via === "prisma-model" && x.origin.line === 11);
    expect(f?.status, JSON.stringify(ok.report.database!.queries!.findings.map((x) => [x.origin.line, x.status, x.message]))).toBe("runs-on-migrated");
    expect(f?.question).toBe("candidate-query-on-migrated-schema");
    // Same code and schema, but the migration that adds the column is missing.
    const bad = await check({ "src/users.ts": code, "prisma/schema.prisma": schema("\n  nickname  String?") }, "no-migration");
    const b = bad.report.database!.queries!.findings.find((x) => x.via === "prisma-model" && x.origin.line === 11);
    expect(b?.status).toBe("regression");
    expect(bad.report.exitCode).toBe(1);
  }, 300_000);
});

describe("Prisma's query compiler (engineType = \"client\")", () => {
  it("runs calls through @prisma/adapter-pg at the project's version, as the project does", async () => {
    const v = "6.16.1";
    const dir = tempDir("crashpad-prisma-qc-");
    g(dir, "init", "-q", "-b", "main");
    const files: Record<string, string> = {
      ...BASE_FILES,
      "package.json": JSON.stringify({ name: "blog", private: true, dependencies: { "@prisma/client": v, "@prisma/adapter-pg": v }, devDependencies: { prisma: v } }),
      "package-lock.json": JSON.stringify({ name: "blog", lockfileVersion: 3, packages: { "": { name: "blog" }, "node_modules/@prisma/client": { version: v }, "node_modules/prisma": { version: v } } }),
      "prisma/schema.prisma": schema().replace('provider        = "prisma-client-js"', 'provider        = "prisma-client"\n  engineType      = "client"\n  output          = "../src/generated"'),
    };
    for (const [f, c] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
      fs.writeFileSync(path.join(dir, f), c);
    }
    g(dir, "add", "-A");
    g(dir, "commit", "-q", "-m", "baseline");
    const base = g(dir, "rev-parse", "HEAD");
    fs.mkdirSync(path.join(dir, "prisma/migrations/0002_nick"), { recursive: true });
    fs.writeFileSync(path.join(dir, "prisma/migrations/0002_nick/migration.sql"), 'ALTER TABLE "users" ADD COLUMN "nickname" TEXT;\n');
    g(dir, "add", "-A");
    g(dir, "commit", "-q", "-m", "additive");
    const head = g(dir, "rev-parse", "HEAD");
    const r = await runSuite({ repoRoot: dir, projectDir: ".", base: { ref: "main", commit: base, source: new GitSource(dir, base, "main") }, candidate: { label: "additive", commit: head, source: new GitSource(dir, head, "additive"), code: { root: dir, commit: head } }, databaseUrl: DB_URL, discover: discoverer(), deadlineMs: 240_000 });
    const q = r.report.database!.queries!;
    const dump = JSON.stringify({ f: q.findings.map((f) => [f.origin.line, f.status, f.message]), u: q.unsupported.map((u) => [u.origin.line, u.reason]), p: q.prisma }, null, 1);
    expect(q.prisma?.baseline.schemaNotes.join(" "), dump).toMatch(/query compiler/);
    expect(q.prisma?.baseline.schemaNotes.join(" "), dump).toMatch(/generator is prisma-client/);
    const f = q.findings.find((x) => x.via === "prisma-model" && x.origin.line === 4);
    expect(f?.status, dump).toBe("same");
    expect(f?.sql.split(";\n").length).toBe(2);
    expect(f?.compiledWith).toMatch(/Prisma 6\.16\.1/);
  }, 300_000);
});

describe("Prisma 7 (driver adapters, prisma.config.ts, no URL in the schema)", () => {
  const v = "7.10.1";
  const v7schema = (postTitleMap = "post_title") =>
    schema("", postTitleMap)
      .replace(/generator client \{[^}]*\}/, 'generator client {\n  provider = "prisma-client"\n  output   = "../src/generated/prisma"\n}')
      .replace(/datasource db \{[^}]*\}/, 'datasource db {\n  provider = "postgresql"\n}');
  function repoWith(extra: Record<string, string>): { dir: string; base: string } {
    const dir = tempDir("crashpad-prisma7-");
    g(dir, "init", "-q", "-b", "main");
    const files: Record<string, string> = {
      ...BASE_FILES,
      "package.json": JSON.stringify({ name: "blog", private: true, dependencies: { "@prisma/client": v, "@prisma/adapter-pg": v }, devDependencies: { prisma: v } }),
      "package-lock.json": JSON.stringify({ name: "blog", lockfileVersion: 3, packages: { "": { name: "blog" }, "node_modules/@prisma/client": { version: v }, "node_modules/prisma": { version: v } } }),
      "prisma/schema.prisma": v7schema(),
      // Project code: never run by Crashpad (it would read DATABASE_URL and could do anything).
      "prisma.config.ts": 'import { defineConfig, env } from "prisma/config";\nexport default defineConfig({ schema: "prisma/schema.prisma", migrations: { path: "prisma/migrations" }, datasource: { url: env("DATABASE_URL") } });\n',
      "src/db.ts": 'import { PrismaPg } from "@prisma/adapter-pg";\nimport { PrismaClient } from "./generated/prisma/client";\nconst adapter = new PrismaPg({ connectionString: process.env.DATABASE_URL, idleTimeoutMillis: 60_000 });\nexport const prisma = new PrismaClient({ adapter });\nexport const audited = prisma.$extends({ query: { user: { async findMany({ args, query }) { return query(args); } } } });\n',
      ...extra,
    };
    for (const [f, c] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
      fs.writeFileSync(path.join(dir, f), c);
    }
    g(dir, "add", "-A");
    g(dir, "commit", "-q", "-m", "baseline");
    return { dir, base: g(dir, "rev-parse", "HEAD") };
  }
  async function change(r: { dir: string; base: string }, label: string, files: Record<string, string>): Promise<SuiteResult> {
    g(r.dir, "checkout", "-q", "-B", label, r.base);
    for (const [f, c] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(r.dir, f)), { recursive: true });
      fs.writeFileSync(path.join(r.dir, f), c);
    }
    g(r.dir, "add", "-A");
    g(r.dir, "commit", "-q", "-m", label);
    const head = g(r.dir, "rev-parse", "HEAD");
    return runSuite({ repoRoot: r.dir, projectDir: ".", base: { ref: "main", commit: r.base, source: new GitSource(r.dir, r.base, "main") }, candidate: { label, commit: head, source: new GitSource(r.dir, head, label), code: { root: r.dir, commit: head } }, databaseUrl: DB_URL, discover: discoverer(), deadlineMs: 240_000 });
  }
  const dumpOf = (r: SuiteResult) => {
    const q = r.report.database!.queries!;
    return JSON.stringify({ f: q.findings.filter((f) => f.via === "prisma-model").map((f) => [f.origin.path, f.origin.line, f.status, f.message, f.notes, f.sql]), u: q.unsupported.map((u) => [u.origin.path, u.origin.line, u.reason]), p: q.prisma, n: q.prismaNotice }, null, 1);
  };

  it("runs a Prisma 7 project's calls through @prisma/adapter-pg at its version: additive passes, a rename is caught", async () => {
    const r7 = repoWith({});
    const additive = await change(r7, "additive", { "prisma/migrations/0002_nick/migration.sql": 'ALTER TABLE "users" ADD COLUMN "nickname" TEXT;\n' });
    const dump = dumpOf(additive);
    const q = additive.report.database!.queries!;
    expect(q.prisma?.baseline.version, dump).toBe(v);
    expect(q.prisma?.baseline.problem, dump).toBeNull();
    expect(q.prisma?.baseline.schemaNotes.join(" "), dump).toMatch(/Prisma 7 runs through a driver adapter/);
    expect(at(additive, 3)?.status, dump).toBe("same");
    expect(at(additive, 4)?.status, dump).toBe("same");
    expect(at(additive, 4)?.compiledWith, dump).toMatch(/Prisma 7\.10\.1/);
    expect(at(additive, 5)?.status, dump).toBe("same"); // a write: result and stored rows
    // The query extension still blocks the calls it wraps.
    expect(unsupportedAt(additive, 10)?.reason, dump).toMatch(/query component/);

    const rename = await change(r7, "rename", { "prisma/migrations/0002_rename/migration.sql": 'ALTER TABLE "posts" RENAME COLUMN "post_title" TO "title";\n' });
    const d2 = dumpOf(rename);
    expect(at(rename, 4)?.status, d2).toBe("regression"); // include: { posts: true } reads post_title
    expect(at(rename, 5)?.status, d2).toBe("regression"); // inserts post_title
    expect(at(rename, 3)?.status, d2).toBe("same"); // users only
  }, 600_000);

  it("applies the project's global omit to its own client: dropping an omitted column doesn't break a plain read", async () => {
    const withSecret = v7schema().replace("posts     Post[]", 'posts     Post[]\n  secret    String?\n  @@map("users")').replace(/(secret    String\?\n  @@map\("users"\))\n  @@map\("users"\)/, "$1");
    const r7 = repoWith({
      "prisma/schema.prisma": withSecret,
      "prisma/migrations/0001_init/migration.sql": `${BASE_FILES["prisma/migrations/0001_init/migration.sql"]}ALTER TABLE "users" ADD COLUMN "secret" TEXT;\n`,
      "src/db.ts": 'import { PrismaPg } from "@prisma/adapter-pg";\nimport { PrismaClient } from "./generated/prisma/client";\nconst OMIT = { user: { secret: true } } as const;\nexport const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }), omit: OMIT });\nexport const audited = prisma;\n',
    });
    const r = await change(r7, "drop-secret", { "prisma/migrations/0002_drop/migration.sql": 'ALTER TABLE "users" DROP COLUMN "secret";\n' });
    const dump = dumpOf(r);
    expect(r.report.database!.queries!.coverage.clients.join(" "), dump).toMatch(/global omit/);
    // byId: findUnique without select. The app's client never selects users.secret, and neither does Crashpad's.
    expect(at(r, 3)?.status, dump).toBe("same");
  }, 600_000);

  it("takes a filter's related runtime values from one row", async () => {
    const r7 = repoWith({ "src/posts.ts": 'import { prisma } from "./db";\nexport const drop = (id: number, title: string) => prisma.post.delete({ where: { id, title } });\nexport const find = (id: number, authorId: number) => prisma.post.findFirst({ where: { id, authorId } });\n' });
    const r = await change(r7, "additive", { "prisma/migrations/0002_nick/migration.sql": 'ALTER TABLE "users" ADD COLUMN "nickname" TEXT;\n' });
    const dump = dumpOf(r);
    const f = (line: number) => r.report.database!.queries!.findings.find((x) => x.via === "prisma-model" && x.origin.path === "src/posts.ts" && x.origin.line === line);
    expect(f(2)?.status, dump).toBe("same");
    expect(f(2)?.params.map((x) => x.basis).join(" "), dump).toMatch(/from one row with id, title/);
    expect(f(3)?.params.map((x) => x.basis).join(" "), dump).toMatch(/from one row with id, authorId/);
    // findFirst found the row: the result isn't null.
    expect(JSON.stringify(f(3)?.baseline), dump).not.toMatch(/"rowCount":0/);
  }, 600_000);

  it("validates its client against the project's own prisma-client output: SQL, parameters, results, stored data", async () => {
    const r7 = repoWith({
      "src/db.ts": 'import { PrismaPg } from "@prisma/adapter-pg";\nimport { PrismaClient } from "./generated/prisma/client";\nconst adapter = new PrismaPg({ connectionString: process.env.DATABASE_URL });\nexport const prisma = new PrismaClient({ adapter });\nexport const audited = prisma.$extends({ query: { user: { async findMany({ args, query }) { return query(args); } } } });\nexport const lean = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }), omit: { user: { email: true } } });\nimport { readReplicas } from "@prisma/extension-read-replicas";\nconst replica = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.REPLICA_URL }) });\nexport const routed = prisma.$extends(readReplicas({ replicas: [replica] }));\n',
      "src/more.ts": 'import { audited, lean, routed } from "./db";\nexport const posts = () => audited.post.findMany({ include: { author: true } });\nexport const people = () => lean.user.findMany({ include: { posts: true } });\nexport const rename = (id: number) => lean.user.update({ where: { id }, data: { role: "ADMIN" } });\nexport const routedPosts = (authorId: number) => routed.post.findMany({ where: { authorId } });\nexport const routedWrite = (id: number) => routed.post.update({ where: { id }, data: { title: "x" } });\n',
      "package-lock.json": JSON.stringify({ name: "blog", lockfileVersion: 3, packages: { "": { name: "blog" }, "node_modules/@prisma/client": { version: v }, "node_modules/prisma": { version: v }, "node_modules/@prisma/extension-read-replicas": { version: "0.5.0" } } }),
    });
    const before = process.env.CRASHPAD_PRISMA_FIDELITY;
    process.env.CRASHPAD_PRISMA_FIDELITY = "40:7";
    let r: SuiteResult;
    try {
      r = await change(r7, "unchanged", { "README.md": "unchanged\n" });
    } finally {
      if (before === undefined) delete process.env.CRASHPAD_PRISMA_FIDELITY;
      else process.env.CRASHPAD_PRISMA_FIDELITY = before;
    }
    const fid = r.report.database!.queries!.prisma?.fidelity;
    const dump = JSON.stringify({ fid, d: dumpOf(r).slice(0, 3000) }, null, 1);
    expect(fid?.notComparable, dump).toBeUndefined();
    expect(fid?.reference, dump).toMatch(/project's own prisma-client generator block/);
    expect(fid?.mismatches, dump).toEqual([]);
    expect(fid!.compared, dump).toBeGreaterThanOrEqual(8);
    expect(fid!.matches, dump).toBe(fid!.compared);
    for (const k of ["relations", "omit", "transaction", "extended client", "read replicas", "write"]) expect(fid!.byCategory?.[k]?.compared ?? 0, `${k}\n${dump}`).toBeGreaterThan(0);
    expect(fid!.byDimension!.state.compared, dump).toBeGreaterThan(0);
  }, 600_000);

  it("chooses single elements for list-column filters (has, hasSome, hasEvery), never a nested list", async () => {
    const r7 = repoWith({
      "prisma/schema.prisma": v7schema().replace('authorId Int    @map("author_id")', 'authorId Int    @map("author_id")\n  tags     String[]'),
      "prisma/migrations/0001_init/migration.sql": `${BASE_FILES["prisma/migrations/0001_init/migration.sql"]}ALTER TABLE "posts" ADD COLUMN "tags" TEXT[];\n`,
      "src/tags.ts": 'import { prisma } from "./db";\nexport const some = (t: string) => prisma.post.findMany({ where: { tags: { hasSome: [t] } } });\nexport const whole = (ts: string[]) => prisma.post.findMany({ where: { tags: { hasSome: ts } } });\nexport const one = (t: string) => prisma.post.findMany({ where: { tags: { has: t } } });\nexport const every = (a: string, b: string) => prisma.post.findMany({ where: { tags: { hasEvery: [a, b] } } });\n',
    });
    const r = await change(r7, "unchanged", { "README.md": "x\n" });
    const dump = dumpOf(r);
    const q = r.report.database!.queries!;
    const at = (line: number) => q.findings.find((f) => f.via === "prisma-model" && f.origin.path === "src/tags.ts" && f.origin.line === line);
    for (const line of [2, 3, 4, 5]) {
      expect(q.unsupported.find((u) => u.origin.path === "src/tags.ts" && u.origin.line === line)?.reason, `${line}\n${dump}`).toBeUndefined();
      expect(at(line)?.status, `${line}\n${dump}`).toBe("same");
      for (const p of at(line)!.params) expect(String(p.value), `${line}\n${dump}`).not.toMatch(/^\[/);
    }
    expect(at(2)!.params[0]!.basis, dump).toMatch(/an element of Post.tags/);
  }, 600_000);

  it("runs calls with the generator their client is generated by, when the schema declares several", async () => {
    const r7 = repoWith({ "prisma/schema.prisma": v7schema().replace("datasource db {", 'generator workspaceClient {\n  provider = "prisma-client"\n  output   = "./generated"\n}\n\ndatasource db {') });
    const r = await change(r7, "additive", { "prisma/migrations/0002_nick/migration.sql": 'ALTER TABLE "users" ADD COLUMN "nickname" TEXT;\n' });
    const dump = dumpOf(r);
    const q = r.report.database!.queries!;
    expect(q.prisma?.baseline.problem, dump).toBeNull();
    expect(q.prisma?.baseline.schemaNotes.join(" "), dump).toMatch(/client is the one this client is generated by \(it imports PrismaClient from src\/generated\/prisma\/client\)/);
    expect(at(r, 3)?.status, dump).toBe("same");
  }, 600_000);

  it("reports a column the baseline schema expects but the baseline migrations don't create, with evidence, apart from regressions", async () => {
    const r7 = repoWith({ "prisma/schema.prisma": v7schema().replace("posts     Post[]", "posts     Post[]\n  nickname  String?") });
    const r = await change(r7, "unchanged", { "README.md": "x\n" });
    const dump = dumpOf(r);
    const q = r.report.database!.queries!;
    const incs = q.prisma?.baselineIncompatibilities ?? [];
    expect(incs.map((i) => [i.kind, i.object]), dump).toEqual([["missing-column", "users.nickname"]]);
    expect(incs[0]!.declaredAt, dump).toEqual({ file: "prisma/schema.prisma", line: expect.any(Number), text: "nickname  String?" });
    expect(incs[0]!.calls, dump).toBeGreaterThan(0);
    expect(incs[0]!.examples[0]!.sql, dump).toMatch(/"nickname"/);
    const affected = q.findings.filter((f) => f.baselineIncompatibility);
    expect(affected.every((f) => f.status === "could-not-run-at-baseline"), dump).toBe(true);
    expect(q.findings.filter((f) => f.status === "regression" || f.status === "changed-result"), dump).toEqual([]);
    expect(affected[0]!.message, dump).toMatch(/isn't known from this run/);
    expect(renderSuiteMarkdown(r.report), dump).toMatch(/Schema and migrations disagree at the baseline:.*users\.nickname.*prisma\/schema\.prisma:\d+/);
  }, 600_000);

  it("doesn't run calls on a client whose adapter sets a different schema, and says why", async () => {
    const r7 = repoWith({ "src/db.ts": 'import { PrismaPg } from "@prisma/adapter-pg";\nimport { PrismaClient } from "./generated/prisma/client";\nexport const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }, { schema: "analytics" }) });\nexport const audited = prisma;\n' });
    const r = await change(r7, "additive", { "prisma/migrations/0002_nick/migration.sql": 'ALTER TABLE "users" ADD COLUMN "nickname" TEXT;\n' });
    const dump = dumpOf(r);
    expect(unsupportedAt(r, 3)?.reason, dump).toMatch(/sets the database schema to "analytics"/);
    expect(r.report.database!.queries!.findings.filter((f) => f.via === "prisma-model"), dump).toEqual([]);
  }, 300_000);
});

describe("@prisma/adapter-pg before 6.16 (the query compiler on Prisma 6.12)", () => {
  it("runs calls and captures the failed statement as evidence with adapter 6.12", async () => {
    const v = "6.12.0";
    const dir = tempDir("crashpad-prisma-612-");
    g(dir, "init", "-q", "-b", "main");
    const files: Record<string, string> = {
      ...BASE_FILES,
      "package.json": JSON.stringify({ name: "blog", private: true, dependencies: { "@prisma/client": v, "@prisma/adapter-pg": v }, devDependencies: { prisma: v } }),
      "package-lock.json": JSON.stringify({ name: "blog", lockfileVersion: 3, packages: { "": { name: "blog" }, "node_modules/@prisma/client": { version: v }, "node_modules/prisma": { version: v } } }),
      // A field without a migration: the user calls fail at baseline, which needs the failed statement as evidence.
      "prisma/schema.prisma": schema()
        .replace('previewFeatures = []', 'previewFeatures = ["queryCompiler", "driverAdapters"]\n  engineType      = "client"')
        .replace("posts     Post[]", "posts     Post[]\n  nickname  String?"),
      "src/db.ts": 'import { PrismaClient } from "@prisma/client";\nimport { PrismaPg } from "@prisma/adapter-pg";\nexport const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }) });\nexport const audited = prisma;\n',
    };
    for (const [f, c] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
      fs.writeFileSync(path.join(dir, f), c);
    }
    g(dir, "add", "-A");
    g(dir, "commit", "-q", "-m", "baseline");
    const base = g(dir, "rev-parse", "HEAD");
    fs.writeFileSync(path.join(dir, "README.md"), "unchanged\n");
    g(dir, "add", "-A");
    g(dir, "commit", "-q", "-m", "unchanged");
    const head = g(dir, "rev-parse", "HEAD");
    const r = await runSuite({ repoRoot: dir, projectDir: ".", base: { ref: "main", commit: base, source: new GitSource(dir, base, "main") }, candidate: { label: "unchanged", commit: head, source: new GitSource(dir, head, "unchanged"), code: { root: dir, commit: head } }, databaseUrl: DB_URL, discover: discoverer(), deadlineMs: 300_000 });
    const q = r.report.database!.queries!;
    const dump = JSON.stringify({ f: q.findings.filter((f) => f.via === "prisma-model").map((f) => [f.origin.line, f.status, f.message.slice(0, 200), f.sql.slice(0, 200), f.notes]), u: q.unsupported.map((u) => [u.origin.line, u.reason.slice(0, 300)]), p: q.prisma }, null, 1);
    // The runner ran: no call lost to a crash.
    expect(q.unsupported.filter((u) => /runner exited without results/.test(u.reason)), dump).toEqual([]);
    expect(q.prisma?.baseline.version, dump).toBe(v);
    // post.create runs on both databases, with its stored rows compared.
    const create = at(r, 5);
    expect(create?.status, dump).toBe("same");
    expect(create?.notes.join(" "), dump).toMatch(/stored data was compared in the table\(s\) Prisma's SQL wrote to \("public"\."posts"\)/);
    // The user calls fail at baseline on the missing column, with the failed statement as evidence; none is a regression.
    const incs = q.prisma?.baselineIncompatibilities ?? [];
    expect(incs.map((i) => i.object), dump).toEqual(["users.nickname"]);
    expect(incs[0]!.examples[0]!.sql, dump).toMatch(/"nickname"/);
    expect(q.findings.filter((f) => f.status === "regression" || f.status === "changed-result"), dump).toEqual([]);
  }, 600_000);
});

