import { createHash } from "node:crypto";
import path from "node:path";
import type { Source } from "../source.ts";
import { projectLibraryVersions, workspaceDirs } from "../queries/modules.ts";
import type { PrismaSetup } from "../queries/types.ts";
import { readPrismaConfig } from "./config.ts";

/**
 * The project's Prisma setup, read statically: where its schema is and which
 * @prisma/client version its lockfile resolves. Nothing is installed or run here.
 */

const join = (d: string, n: string) => (d === "." || d === "" ? n : `${d}/${n}`);

/** Prisma versions whose engine Crashpad can drive: interactive transactions (GA in 4.7) through Prisma 7 (driver adapters only). */
export const PRISMA_SUPPORTED = { min: "4.7.0", belowMajor: 8 };

export function prismaVersionProblem(v: string): string | null {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(v);
  if (!m) return `Prisma version ${v} isn't a release version`;
  const [maj, min] = [Number(m[1]), Number(m[2])];
  if (maj >= PRISMA_SUPPORTED.belowMajor) return `Prisma ${v}: Prisma ${PRISMA_SUPPORTED.belowMajor} and later aren't supported yet`;
  if (maj < 4 || (maj === 4 && min < 7)) return `Prisma ${v}: versions before ${PRISMA_SUPPORTED.min} have no generally available interactive transactions, which Crashpad needs to roll every call back`;
  return null;
}

export async function prismaSetup(source: Source, root: string): Promise<PrismaSetup> {
  const versions = (await projectLibraryVersions(source, root, ["@prisma/client"]))["@prisma/client"] ?? [];
  const found = new Set<string>();
  const dirs = [root, ...(await workspaceDirs(source, root)).map((w) => join(root, w))];
  for (const d of dirs) {
    // prisma.config.ts (read statically, never run): its schema setting wins, as it does for Prisma's CLI.
    const cfg = await readPrismaConfig(source, d);
    if (cfg?.schema && ((await source.readFile(cfg.schema)) !== null || (await prismaFiles(source, cfg.schema)).length)) {
      found.add(cfg.schema);
      continue;
    }
    // package.json "prisma": { "schema": "…" }
    const pkg = await source.readFile(join(d, "package.json"));
    if (pkg) {
      try {
        const p = (JSON.parse(pkg) as { prisma?: { schema?: string } }).prisma?.schema;
        if (typeof p === "string") {
          const rel = path.posix.normalize(join(d, p.replace(/^\.\//, "").replace(/\/$/, "")));
          if (rel.startsWith("..")) continue; // outside the repository
          if ((await source.readFile(rel)) !== null || (await prismaFiles(source, rel)).length) found.add(rel);
          continue;
        }
      } catch {
        /* not JSON */
      }
    }
    let here = false;
    for (const c of ["prisma/schema.prisma", "schema.prisma"]) {
      if ((await source.readFile(join(d, c))) !== null) {
        found.add(join(d, c));
        here = true;
      }
    }
    if (!here && (await prismaFiles(source, join(d, "prisma/schema"))).length) found.add(join(d, "prisma/schema"));
  }
  const list = [...found].sort();
  // Each schema belongs to the nearest folder above it with a package.json (its package).
  const owners: Record<string, string> = {};
  for (const sc of list) {
    const parts = sc.split("/").slice(0, -1);
    let owner = ".";
    for (let i = parts.length; i > 0; i--) {
      const dir = parts.slice(0, i).join("/");
      if ((await source.readFile(`${dir}/package.json`)) !== null) {
        owner = dir;
        break;
      }
    }
    owners[sc] = owner;
  }
  if (list.length === 1) return { schemaPath: list[0]!, schemas: list, owners, versions };
  if (!list.length) return { schemaPath: null, schemaProblem: "no Prisma schema was found (prisma/schema.prisma, schema.prisma, prisma/schema/, or package.json prisma.schema)", versions };
  return { schemaPath: null, schemas: list, owners, schemaProblem: `several Prisma schemas were found (${list.join(", ")})`, versions };
}

/** The .prisma files of a multi-file schema folder, relative to it, including subfolders (as Prisma reads them). */
export async function prismaFiles(source: Source, folder: string, depth = 0): Promise<string[]> {
  const here = ((await source.listFiles(folder)) ?? []).filter((f) => f.endsWith(".prisma"));
  if (depth >= 4) return here;
  for (const d of (await source.listDirs(folder)) ?? []) {
    if (d === "migrations" || d.startsWith(".") || d === "node_modules") continue;
    for (const f of await prismaFiles(source, join(folder, d), depth + 1)) here.push(`${d}/${f}`);
  }
  return here.sort();
}

export interface PreparedSchema {
  /** One schema text, ready for `prisma generate`. */
  text: string;
  hash: string;
  /** Changes Crashpad made, shown in the report. */
  notes: string[];
  /** The project uses Prisma's query compiler (engineType = "client"), which runs through a driver adapter. */
  adapter: "pg" | null;
  /** The generated client's entry file (prisma-client emits client.ts; prisma-client-js index.js). */
  entry?: string;
}

/**
 * Read the schema at a commit and keep only what Prisma Client needs: the datasource (with
 * its URL replaced by an environment variable Crashpad sets to a test database) and the
 * prisma-client-js generator with its preview features. Other generators are project code
 * (or third-party packages) and are never run.
 */
/**
 * With several Prisma Client generators, the one a call's client is generated by: from where
 * the client's PrismaClient is imported. "@prisma/client" means the prisma-client-js generator
 * with the default output; a path means the generator whose output directory (resolved from the
 * schema's folder) contains it. Null, with why, when that can't be told.
 */
export function selectGenerator(gens: string[], schemaPath: string, clientImport: string | undefined): { index: number } | { problem: string } {
  const describe = gens.map((g) => {
    const name = /generator\s+(\w+)/.exec(g)?.[1] ?? "?";
    const provider = /provider\s*=\s*"([^"]+)"/.exec(g)?.[1] ?? "?";
    const out = /^\s*output\s*=\s*"([^"]+)"/m.exec(g)?.[1];
    return { name, provider, out };
  });
  const list = describe.map((d) => `${d.name} (${d.provider}${d.out ? `, output ${d.out}` : ""})`).join(", ");
  if (!clientImport) return { problem: `the schema has several Prisma Client generators (${list}) and Crashpad didn't see where the call's PrismaClient is imported from, which tells them apart` };
  const schemaDir = schemaPath.endsWith(".prisma") ? path.posix.dirname(schemaPath) : schemaPath;
  let hits: number[];
  if (clientImport === "@prisma/client" || clientImport.startsWith("@prisma/client/")) {
    hits = describe.flatMap((d, i) => (d.provider === "prisma-client-js" && (!d.out || /node_modules\/(@prisma\/client|\.prisma\/client)/.test(d.out)) ? [i] : []));
  } else {
    const target = path.posix.normalize(clientImport);
    hits = describe.flatMap((d, i) => {
      if (!d.out) return [];
      const outDir = path.posix.normalize(path.posix.join(schemaDir, d.out));
      return target === outDir || target.startsWith(`${outDir}/`) ? [i] : [];
    });
  }
  if (hits.length === 1) return { index: hits[0]! };
  return { problem: `the schema has several Prisma Client generators (${list}); the call's client imports PrismaClient from ${clientImport}, which ${hits.length ? "matches more than one of them" : "matches none of their outputs"}` };
}

/** How many Prisma Client generators a schema (file or folder) declares. */
export async function clientGeneratorCount(source: Source, schemaPath: string): Promise<number> {
  let text = await source.readFile(schemaPath);
  if (text === null) text = (await Promise.all((await prismaFiles(source, schemaPath)).map((f) => source.readFile(join(schemaPath, f))))).join("\n");
  return [...(text ?? "").matchAll(/^\s*generator\s+\w+\s*\{[^}]*\}/gm)].filter((g) => /provider\s*=\s*"(prisma-client-js|prisma-client)"/.test(g[0])).length;
}

export async function prepareSchema(source: Source, schemaPath: string, opts: { projectGenerator?: boolean; major?: number; clientImport?: string } = {}): Promise<{ ok: true; schema: PreparedSchema } | { ok: false; reason: string }> {
  let text = await source.readFile(schemaPath);
  if (text === null) {
    const files = await prismaFiles(source, schemaPath);
    if (!files.length) return { ok: false, reason: `the Prisma schema ${schemaPath} isn't present at this commit` };
    const parts: string[] = [];
    for (const f of files) parts.push(`// ${f}\n${(await source.readFile(join(schemaPath, f))) ?? ""}`);
    text = parts.join("\n\n");
  }
  const notes: string[] = [];
  const blocks = [...text.matchAll(/^\s*(generator|datasource)\s+(\w+)\s*\{[^}]*\}/gm)];
  const ds = blocks.filter((b) => b[1] === "datasource");
  if (ds.length !== 1) return { ok: false, reason: `the Prisma schema has ${ds.length} datasource blocks` };
  const provider = /provider\s*=\s*"([^"]+)"/.exec(ds[0]![0])?.[1];
  if (provider !== "postgresql" && provider !== "postgres") return { ok: false, reason: `the Prisma datasource provider is ${provider ?? "unknown"}; only PostgreSQL is supported` };
  const gens = blocks.filter((b) => b[1] === "generator");
  let client = gens.filter((g) => /provider\s*=\s*"(prisma-client-js|prisma-client)"/.test(g[0]));
  if (client.length > 1) {
    const pick = selectGenerator(client.map((g) => g[0]), schemaPath, opts.clientImport);
    if ("problem" in pick) return { ok: false, reason: pick.problem };
    notes.push(`of the schema's Prisma Client generators, ${/generator\s+(\w+)/.exec(client[pick.index]![0])?.[1]} is the one this client is generated by (it imports PrismaClient from ${opts.clientImport})`);
    client = [client[pick.index]!];
  }
  const preview = client[0] ? /previewFeatures\s*=\s*(\[[^\]]*\])/.exec(client[0][0])?.[1] : undefined;
  // engineType = "client" (and the earlier queryCompiler preview) builds SQL with Prisma's query compiler instead of
  // the Rust engine; the SQL can differ, so Crashpad uses the same, through @prisma/adapter-pg.
  // Prisma 7 has only the query compiler, run through a driver adapter; the schema holds no URL.
  const v7 = (opts.major ?? 0) >= 7;
  const compiler = v7 || (!!client[0] && (/engineType\s*=\s*"client"/.test(client[0][0]) || /"queryCompiler"/.test(preview ?? "")));
  if (v7) notes.push("Prisma 7 runs through a driver adapter: Crashpad uses @prisma/adapter-pg at the same version. The SQL comes from Prisma's query compiler for PostgreSQL either way; the project's own adapter and its connection settings aren't used");
  else if (compiler) notes.push('the schema uses Prisma\'s query compiler (engineType = "client"); Crashpad uses it too, through @prisma/adapter-pg at the same version');
  if (client[0] && /provider\s*=\s*"prisma-client"/.test(client[0][0])) notes.push("the schema's generator is prisma-client; Crashpad generates prisma-client-js at the same version, which uses the same query engine");
  const dropped = gens.filter((g) => !client.includes(g)).map((g) => g[2]);
  if (dropped.length) notes.push(`generators not run: ${dropped.join(", ")} (only Prisma Client is generated)`);
  // Remove all generator and datasource blocks, then add Crashpad's.
  let body = text;
  for (const b of blocks) body = body.replace(b[0], "");
  const dsBody = ds[0]![0]
    .replace(/^\s*datasource\s+(\w+)\s*\{/, "datasource $1 {")
    .replace(/^\s*(url|directUrl|shadowDatabaseUrl)\s*=.*$/gm, "")
    .replace(/\}\s*$/, v7 ? "}" : `  url = env("CRASHPAD_PRISMA_URL")\n}`);
  if (opts.projectGenerator) {
    // Validation only (fidelity): the project's own Prisma Client generator block, with only its output moved. For
    // prisma-client, the module wiring is set so Node can load its TypeScript output (ES modules, .ts imports);
    // that changes how its files import each other, not how queries are built.
    if (!client[0]) return { ok: false, reason: "the schema has no Prisma Client generator" };
    const isNew = /provider\s*=\s*"prisma-client"/.test(client[0][0]);
    let gen = client[0][0].replace(/^\s*output\s*=.*$/m, "");
    if (v7) gen = gen.replace(/^\s*engineType\s*=.*$/m, "");
    if (isNew) gen = gen.replace(/^\s*(importFileExtension|moduleFormat)\s*=.*$/gm, "");
    gen = gen.replace(/\}\s*$/, `  output = "CRASHPAD_OUTPUT"\n${isNew ? '  importFileExtension = "ts"\n  moduleFormat = "esm"\n' : ""}}`).trim();
    const out = `${gen}\n\n${dsBody}\n\n${body}`;
    const note = isNew ? "the project's own prisma-client generator block (ES modules with .ts imports, so Node can load it; query building is unchanged)" : "the project's own Prisma Client generator block";
    return { ok: true, schema: { text: out, hash: createHash("sha256").update(out).digest("hex").slice(0, 16), notes: [note], adapter: compiler ? "pg" : null, entry: isNew ? "client.ts" : "index.js" } };
  }
  const head = `generator client {\n  provider = "prisma-client-js"\n  output   = "CRASHPAD_OUTPUT"\n${preview ? `  previewFeatures = ${preview}\n` : ""}${compiler && !v7 ? '  engineType = "client"\n' : ""}}\n\n${dsBody}\n`;
  const out = `${head}\n${body}`;
  return { ok: true, schema: { text: out, hash: createHash("sha256").update(out).digest("hex").slice(0, 16), notes, adapter: compiler ? "pg" : null } };
}

/**
 * The schema a call's client uses: the one whose package contains the file that creates the
 * client (longest match). With one schema, that one. Null when it can't be told.
 */
export function schemaForCall(setup: PrismaSetup | undefined, clientAt: string | undefined): { schema: string } | { problem: string } {
  const schemas = setup?.schemas ?? (setup?.schemaPath ? [setup.schemaPath] : []);
  if (!schemas.length) return { problem: setup?.schemaProblem ?? "no Prisma schema was found" };
  if (schemas.length === 1) return { schema: schemas[0]! };
  if (!clientAt) return { problem: `several Prisma schemas were found (${schemas.join(", ")}) and Crashpad didn't see where this call's client is created` };
  const owning = schemas
    .map((sc) => ({ sc, owner: setup?.owners?.[sc] ?? "." }))
    .filter((x) => x.owner === "." || clientAt === x.owner || clientAt.startsWith(`${x.owner}/`))
    .sort((a, b) => b.owner.length - a.owner.length);
  if (!owning.length || (owning.length > 1 && owning[0]!.owner.length === owning[1]!.owner.length)) return { problem: `several Prisma schemas were found (${schemas.join(", ")}); none belongs to the package that creates this call's client (${clientAt})` };
  return { schema: owning[0]!.sc };
}
