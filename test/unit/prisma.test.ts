import { describe, expect, it } from "vitest";
import { compareState, inputDependent } from "../../src/prisma/engine.ts";
import { prepareSchema, prismaSetup, prismaVersionProblem, schemaForCall, selectGenerator } from "../../src/prisma/project.ts";
import { toolchainEnv } from "../../src/prisma/toolchain.ts";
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

const SCHEMA = `generator client {
  provider        = "prisma-client-js"
  previewFeatures = ["relationJoins"]
  output          = "../generated"
  binaryTargets   = ["native", "linux-musl"]
}
generator zod {
  provider = "zod-prisma-types"
}
datasource db {
  provider     = "postgresql"
  url          = env("DATABASE_URL")
  directUrl    = env("DIRECT_URL")
  relationMode = "prisma"
}
model User {
  id Int @id
}
`;

describe("Prisma schema preparation", () => {
  it("keeps Prisma Client's generator settings that change SQL, and nothing that runs project code", async () => {
    const r = await prepareSchema(new MemSource({ "prisma/schema.prisma": SCHEMA }), "prisma/schema.prisma");
    if (!r.ok) throw new Error(r.reason);
    const t = r.schema.text;
    expect(t).toMatch(/provider = "prisma-client-js"/);
    expect(t).toMatch(/previewFeatures = \["relationJoins"\]/);
    expect(t).not.toMatch(/zod|binaryTargets|DIRECT_URL|DATABASE_URL|\.\.\/generated/);
    expect(t).toMatch(/url = env\("CRASHPAD_PRISMA_URL"\)/);
    // relationMode changes the SQL Prisma sends (emulated relations): kept.
    expect(t).toMatch(/relationMode = "prisma"/);
    expect(r.schema.adapter).toBeNull();
    expect(r.schema.notes.join(" ")).toMatch(/generators not run: zod/);
  });

  it("uses the query compiler when the project does, and refuses other databases", async () => {
    const qc = await prepareSchema(new MemSource({ "s.prisma": SCHEMA.replace('provider        = "prisma-client-js"', 'provider = "prisma-client"\n  engineType = "client"') }), "s.prisma");
    expect(qc.ok && qc.schema.adapter).toBe("pg");
    expect(qc.ok && qc.schema.text).toMatch(/engineType = "client"/);
    const my = await prepareSchema(new MemSource({ "s.prisma": SCHEMA.replace('"postgresql"', '"mysql"') }), "s.prisma");
    expect(my).toEqual({ ok: false, reason: expect.stringMatching(/only PostgreSQL/) });
  });

  it("prepares a Prisma 7 schema: no datasource URL, a driver adapter, no engineType", async () => {
    const v7 = SCHEMA.replace('provider        = "prisma-client-js"', 'provider = "prisma-client"\n  engineType = "client"');
    const r = await prepareSchema(new MemSource({ "s.prisma": v7 }), "s.prisma", { major: 7 });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.schema.adapter).toBe("pg");
    expect(r.schema.text).not.toMatch(/\burl\s*=/);
    expect(r.schema.text).not.toMatch(/engineType/);
    expect(r.schema.text).toMatch(/provider = "prisma-client-js"/);
    expect(r.schema.notes.join(" ")).toMatch(/Prisma 7 runs through a driver adapter/);
    // Prisma 6 keeps the URL from an environment variable Crashpad sets.
    const r6 = await prepareSchema(new MemSource({ "s.prisma": SCHEMA }), "s.prisma", { major: 6 });
    expect(r6.ok && r6.schema.text).toMatch(/url = env\("CRASHPAD_PRISMA_URL"\)/);
  });

  it("joins a multi-file schema folder, subfolders included (as Prisma reads it)", async () => {
    const r = await prepareSchema(new MemSource({ "prisma/schema/base.prisma": SCHEMA.replace(/model User[\s\S]*$/, ""), "prisma/schema/user.prisma": "model User {\n  id Int @id\n}\n", "prisma/schema/models/poll.prisma": "model Poll {\n  id Int @id\n}\n", "prisma/schema/migrations/0001_init/migration.sql": "CREATE TABLE x ();\n" }), "prisma/schema");
    expect(r.ok && r.schema.text).toMatch(/model User/);
    expect(r.ok && r.schema.text).toMatch(/model Poll/);
    expect(r.ok && r.schema.text).not.toMatch(/CREATE TABLE/);
  });
});

describe("Prisma versions and schemas", () => {
  it("runs only versions whose engine Crashpad can drive", () => {
    expect(prismaVersionProblem("6.8.2")).toBeNull();
    expect(prismaVersionProblem("4.7.0")).toBeNull();
    expect(prismaVersionProblem("4.6.1")).toMatch(/interactive transactions/);
    expect(prismaVersionProblem("7.0.0")).toBeNull();
    expect(prismaVersionProblem("7.10.1")).toBeNull();
    expect(prismaVersionProblem("8.0.0")).toMatch(/Prisma 8 and later aren't supported yet/);
  });

  it("picks each call's schema from the package that creates its client", async () => {
    const src = new MemSource({
      "package.json": JSON.stringify({ workspaces: ["packages/*", "examples/*"] }),
      "packages/prisma/package.json": "{}",
      "packages/prisma/schema.prisma": SCHEMA,
      "examples/base/package.json": "{}",
      "examples/base/prisma/schema.prisma": SCHEMA,
      "package-lock.json": JSON.stringify({ packages: { "node_modules/@prisma/client": { version: "6.8.2" } } }),
    });
    const setup = await prismaSetup(src, ".");
    expect(setup.schemas).toEqual(["examples/base/prisma/schema.prisma", "packages/prisma/schema.prisma"]);
    expect(setup.owners).toEqual({ "examples/base/prisma/schema.prisma": "examples/base", "packages/prisma/schema.prisma": "packages/prisma" });
    expect(schemaForCall(setup, "packages/prisma/index.ts")).toEqual({ schema: "packages/prisma/schema.prisma" });
    expect(schemaForCall(setup, "examples/base/src/db.ts")).toEqual({ schema: "examples/base/prisma/schema.prisma" });
    expect(schemaForCall(setup, "apps/web/db.ts")).toEqual({ problem: expect.stringMatching(/none belongs to the package/) });
    expect(schemaForCall(setup, undefined)).toEqual({ problem: expect.stringMatching(/didn't see where this call's client is created/) });
    expect(setup.versions).toEqual([{ version: "6.8.2", from: "package-lock.json", resolved: true }]);
    // package.json "prisma.schema" pointing elsewhere names the same file, normalized.
    const viaPkg = await prismaSetup(new MemSource({ "package.json": JSON.stringify({ workspaces: ["apps/*", "packages/*"] }), "apps/api/package.json": JSON.stringify({ prisma: { schema: "../../packages/prisma/schema.prisma" } }), "packages/prisma/package.json": "{}", "packages/prisma/schema.prisma": SCHEMA }), ".");
    expect(viaPkg.schemas).toEqual(["packages/prisma/schema.prisma"]);
  });
});

describe("Prisma execution environment and failure classes", () => {
  it("passes no credentials or database URLs to npm and Prisma's CLI", () => {
    const saved = { ...process.env };
    try {
      Object.assign(process.env, { DATABASE_URL: "postgres://u:p@h/db", GITHUB_TOKEN: "x", NPM_TOKEN: "y", HTTPS_PROXY: "http://user:pw@proxy:1", npm_config_registry: "https://registry.example.test" });
      const env = toolchainEnv("/tmp/h");
      expect(Object.keys(env).sort()).toEqual(expect.not.arrayContaining(["DATABASE_URL", "GITHUB_TOKEN", "NPM_TOKEN", "HTTPS_PROXY"]));
      expect(env.npm_config_registry).toBe("https://registry.example.test");
      expect(env.HOME).toBe("/tmp/h");
    } finally {
      process.env = saved;
    }
  });

  it("treats input-dependent failures differently from schema failures", () => {
    expect(inputDependent({ code: null, name: "P2025" })).toBe(true);
    expect(inputDependent({ code: "23505", name: "P2002" })).toBe(true);
    expect(inputDependent({ code: null, name: "P2022" })).toBe(false);
    expect(inputDependent({ code: "42703", name: "P2010" })).toBe(false);
  });

  it("compares written tables only when identical baseline runs agree on them", () => {
    const row = ['{"id":1,"title":"x"}'];
    // The migrated run wrote to a table the baseline didn't: a real difference, naming the side.
    const real = compareState({}, { '"public"."posts"': row }, {});
    expect(real.difference).toMatch(/"public"\."posts" on the migrated database only/);
    // The two baseline runs disagree: the capture is unreliable, so neither a match nor a difference is claimed.
    const unreliable = compareState({}, { '"public"."posts"': row }, { '"public"."posts"': row });
    expect(unreliable.difference).toBeNull();
    expect(unreliable.incomplete).toMatch(/two identical baseline runs showed writes to different tables/);
    expect(compareState({ t: row }, { t: row }, { t: row }).difference).toBeNull();
  });

  it("picks the generator a client is generated by when a schema has several, and says when it can't tell", async () => {
    const gens = ['generator client {\n  provider = "prisma-client-js"\n}', 'generator workspaceClient {\n  output   = "./generated"\n  provider = "prisma-client"\n}'];
    expect(selectGenerator(gens, "prisma/schema.prisma", "@prisma/client")).toEqual({ index: 0 });
    expect(selectGenerator(gens, "prisma/schema.prisma", "prisma/generated/client")).toEqual({ index: 1 });
    expect(selectGenerator(gens, "prisma/schema.prisma", "src/elsewhere/client")).toEqual({ problem: expect.stringMatching(/several Prisma Client generators \(client \(prisma-client-js\), workspaceClient \(prisma-client, output \.\/generated\)\).*matches none of their outputs/) });
    expect(selectGenerator(gens, "prisma/schema.prisma", undefined)).toEqual({ problem: expect.stringMatching(/didn't see where the call's PrismaClient is imported from/) });
    const two = SCHEMA.replace("generator zod {", 'generator workspaceClient {\n  output   = "./generated"\n  provider = "prisma-client"\n}\ngenerator zod {');
    // SCHEMA's client generator writes to ../generated (relative to prisma/), i.e. generated/.
    const ok = await prepareSchema(new MemSource({ "prisma/schema.prisma": two }), "prisma/schema.prisma", { clientImport: "generated/index" });
    expect(ok.ok ? ok.schema.notes.join(" ") : ok.reason).toMatch(/client is the one this client is generated by/);
    const viaPackage = await prepareSchema(new MemSource({ "prisma/schema.prisma": two }), "prisma/schema.prisma", { clientImport: "@prisma/client" });
    expect(viaPackage).toEqual({ ok: false, reason: expect.stringMatching(/imports PrismaClient from @prisma\/client, which matches none of their outputs/) });
    const unknown = await prepareSchema(new MemSource({ "prisma/schema.prisma": two }), "prisma/schema.prisma");
    expect(unknown).toEqual({ ok: false, reason: expect.stringMatching(/several Prisma Client generators/) });
  });
});
