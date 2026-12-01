import { describe, expect, it } from "vitest";
import { discoverNode } from "../../src/discovery/node.ts";
import { planMigrations } from "../../src/migrations.ts";
import { readPrismaConfig } from "../../src/prisma/config.ts";
import { prismaSetup } from "../../src/prisma/project.ts";
import type { Source } from "../../src/source.ts";

class MemSource implements Source {
  readonly label = "mem";
  private files: Record<string, string>;
  constructor(files: Record<string, string>) {
    this.files = files;
  }
  async readFile(rel: string) {
    return this.files[rel] ?? null;
  }
  async listFiles(rel: string) {
    const pre = rel === "." ? "" : `${rel}/`;
    const out = Object.keys(this.files).filter((f) => f.startsWith(pre) && !f.slice(pre.length).includes("/")).map((f) => f.slice(pre.length));
    return out.length ? out : null;
  }
  async listDirs(rel: string) {
    const pre = rel === "." ? "" : `${rel}/`;
    const out = [...new Set(Object.keys(this.files).filter((f) => f.startsWith(pre) && f.slice(pre.length).includes("/")).map((f) => f.slice(pre.length).split("/")[0]!))];
    return out.length ? out : null;
  }
}

const DS = 'datasource db {\n  provider = "postgresql"\n}\n';

describe("prisma.config.ts, read statically", () => {
  it("reads string, path.join(__dirname, …) and plain-object forms, relative to the config file", async () => {
    // formbricks-like: defineConfig with relative strings, in a package.
    const a = await readPrismaConfig(new MemSource({ "packages/database/prisma.config.ts": 'import { config } from "dotenv";\nimport { defineConfig, env } from "prisma/config";\nconfig({ quiet: true });\nexport default defineConfig({ schema: "./schema", migrations: { path: "./.prisma-migrations" }, datasource: { url: env("DATABASE_URL") } });\n' }), "packages/database");
    expect(a).toEqual({ file: "packages/database/prisma.config.ts", schema: "packages/database/schema", migrations: "packages/database/.prisma-migrations", unreadable: [] });
    // rallly-like: path.join(__dirname, …).
    const b = await readPrismaConfig(new MemSource({ "packages/database/prisma.config.ts": 'import path from "node:path";\nimport { defineConfig } from "prisma/config";\nexport default defineConfig({ schema: path.join(__dirname, "prisma"), migrations: { path: path.join(__dirname, "prisma/migrations"), seed: "tsx prisma/seed.ts" } });\n' }), "packages/database");
    expect(b?.schema).toBe("packages/database/prisma");
    expect(b?.migrations).toBe("packages/database/prisma/migrations");
    // A plain object at the repository root (.mjs).
    const c = await readPrismaConfig(new MemSource({ "prisma.config.mjs": 'export default { schema: "packages/database/schema", migrations: { path: "packages/database/.prisma-migrations" } };\n' }), ".");
    expect(c?.schema).toBe("packages/database/schema");
    // A computed value is reported, not guessed.
    const d = await readPrismaConfig(new MemSource({ "prisma.config.ts": 'export default defineConfig({ schema: process.env.SCHEMA_PATH });\n' }), ".");
    expect(d?.schema).toBeUndefined();
    expect(d?.unreadable.join(" ")).toMatch(/schema in prisma.config.ts is computed/);
    expect(await readPrismaConfig(new MemSource({}), ".")).toBeNull();
  });

  it("uses the config's schema and migrations for discovery, and says when the migrations aren't committed", async () => {
    const files = {
      "package.json": JSON.stringify({ name: "api", dependencies: { "@prisma/client": "7.10.1" } }),
      "prisma.config.ts": 'export default { schema: "db/schema", migrations: { path: "db/migrations" } };\n',
      "db/schema/base.prisma": DS,
      "db/schema/user.prisma": "model User {\n  id Int @id\n}\n",
      "db/migrations/20250101000000_init/migration.sql": 'CREATE TABLE "User" ("id" INTEGER PRIMARY KEY);\n',
    };
    const found = await discoverNode(new MemSource(files), ".");
    expect((found.layer as Record<string, any>).database).toMatchObject({ migrations: "db/migrations", migrationFormat: "prisma" });
    const setup = await prismaSetup(new MemSource(files), ".");
    expect(setup.schemaPath).toBe("db/schema");
    // The configured folder is generated at deploy time (not committed): reported, not guessed.
    const generated = { ...files, "prisma.config.ts": 'export default { schema: "db/schema", migrations: { path: "db/.prisma-migrations" } };\n' };
    const g = await discoverNode(new MemSource(generated), ".");
    expect((g.layer as Record<string, any>).database?.migrations).toBeUndefined();
    expect(g.missing.map((m) => m.message).join(" ")).toMatch(/sets migrations.path to db\/.prisma-migrations, which has no migrations in the repository/);
  });

  it("reports migration folders without migration.sql (TypeScript data migrations) instead of skipping them", async () => {
    const base = { "m/20250101_init/migration.sql": "CREATE TABLE t (id int);\n", "m/20250102_backfill/migration.ts": "export default async () => {};\n" };
    const cand = { ...base, "m/20250103_add/migration.sql": "ALTER TABLE t ADD COLUMN v text;\n", "m/20250104_fill/migration.ts": "export default async () => {};\n" };
    const project = { paths: { migrations: "m" }, migrationFormat: "prisma" as const } as any;
    const plan = await planMigrations(project, new MemSource(base), project, new MemSource(cand));
    expect(plan.added.map((m) => m.name)).toEqual(["20250103_add"]);
    const notRun = plan.history.filter((h) => h.kind === "not-run-migration");
    expect(notRun.map((h) => h.blocking)).toEqual([false, false]);
    expect(notRun[0]!.message).toMatch(/20250104_fill added by this change has no migration.sql \(migration.ts\)/);
    expect(notRun[1]!.message).toMatch(/1 migration folder\(s\) without migration.sql \(20250102_backfill\)/);
  });
});
