import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { parseStatements, SqlParseError, walk, maxParamNumber, ensureParser } from "../sql/parser.ts";
import type { Source } from "../source.ts";
import { InterpretedFn, Interpreter, isMarkedLib, markLib, Placeholder, Runtime, Unsupported, lookup, text, type Host, type Scope } from "./interpret.ts";
import { normalize, parseModule, projectLibraryVersions, readAliases, readWorkspaces, resolveImport, sameCompileLine, scanFiles, type AstNode, type ParsedModule, type PathAliases } from "./modules.ts";
import { extractSqlFile } from "./sql-files.ts";
import { prismaSetup } from "../prisma/project.ts";
import { DEFAULT_DISCOVERY_LIMITS, type DiscoveredQuery, type DiscoveryLimits, type PrismaCall, type DiscoveryVia, type SourceLoc, type ParamSlot, type QueryDiscovery, type QueryVia, type UnsupportedQuery } from "./types.ts";

/**
 * Static discovery of application queries in Node.js/TypeScript source.
 *
 * Recognized clients (by import, followed across modules and tsconfig path aliases):
 * - node-postgres (`pg`): `Pool`/`Client` instances, `pool.connect()` clients, and
 *   functions that pass their arguments straight to `client.query(text, values)`;
 * - postgres.js (`postgres`): tagged templates and `sql.unsafe(text, values)`;
 * - Prisma Client: `$queryRaw`/`$executeRaw` templates and their `Unsafe` forms. Model
 *   calls (`prisma.user.findMany`) are reported, not tested: Prisma's query engine
 *   generates that SQL at runtime;
 * - Drizzle: query-builder chains, relational queries and `sql` templates, compiled with
 *   Crashpad's own drizzle-orm against tables rebuilt from the project's schema module
 *   by evaluating only its `pgTable(...)` declarations;
 * - Kysely: query-builder chains and `sql` templates, compiled with Crashpad's own kysely.
 * Anything else that looks like SQL handed to a `.query()` method is reported as
 * "unrecognized client", never tested.
 */

const require = createRequire(import.meta.url);

const KYSELY_TERMINALS = new Set(["execute", "executeTakeFirst", "executeTakeFirstOrThrow", "stream"]);
const DRIZZLE_TERMINALS = new Set(["execute", "prepare", "then", "all", "get", "values", "run"]);
const PRISMA_MODEL_OPS: Record<string, "read" | "write"> = {
  findUnique: "read", findUniqueOrThrow: "read", findFirst: "read", findFirstOrThrow: "read", findMany: "read", count: "read", aggregate: "read", groupBy: "read",
  create: "write", createMany: "write", createManyAndReturn: "write", update: "write", updateMany: "write", updateManyAndReturn: "write", upsert: "write", delete: "write", deleteMany: "write",
};
const KYSELY_PLUGINS = new Set(["CamelCasePlugin", "DeduplicateJoinsPlugin", "WithSchemaPlugin", "ParseJSONResultsPlugin", "HandleEmptyInListsPlugin"]);

type ClientKind =
  | { kind: "pg" }
  | { kind: "pg-wrapper"; textArg: number; valuesArg: number | null; via: string }
  | { kind: "postgres-js" }
  /** `blocked`: why model calls on this client can't be run as written (query/result extensions…). `tx`: an interactive-transaction callback's client. */
  | { kind: "prisma"; kysely?: boolean; via?: string; blocked?: string; tx?: boolean; at?: string; omit?: unknown; exts?: ExtScope[]; readReplicas?: boolean; lib?: string }
  | { kind: "drizzle"; init: AstNode | null; module: ParsedModule | null }
  | { kind: "kysely"; init: AstNode | null; module: ParsedModule | null };

type TopBinding =
  /** `changed`: the object/array is modified in place, so its value is only known at runtime (it still names a client if it is one). */
  | { kind: "var"; init: AstNode | null; mutable: boolean; changed?: boolean; pattern?: { key: string } }
  | { kind: "func"; node: AstNode }
  | { kind: "import"; source: string; imported: string }
  | { kind: "class"; node: AstNode };

interface ModuleInfo {
  m: ParsedModule;
  top: Map<string, TopBinding>;
  /** export name → local name, or a re-export. */
  exports: Map<string, { local: string } | { source: string; imported: string }>;
  starExports: string[];
  scope: Scope;
}

export interface DiscoverOptions {
  limits?: Partial<DiscoveryLimits>;
}

export async function discoverQueries(source: Source, root = ".", opts: DiscoverOptions = {}): Promise<QueryDiscovery> {
  await ensureParser();
  const limits = { ...DEFAULT_DISCOVERY_LIMITS, ...(opts.limits ?? {}) };
  const scan = await scanFiles(source, root, limits);
  const aliases = [...(await readWorkspaces(source, root)), ...(await readAliases(source, root))];
  const d = new Discoverer(source, aliases, limits);
  await d.load(scan.files.filter((f) => f.kind === "code").map((f) => ({ path: f.path, text: f.text })));
  const queries: DiscoveredQuery[] = [];
  const unsupported: UnsupportedQuery[] = [];
  for (const f of scan.files) {
    if (f.kind === "sql") {
      const r = extractSqlFile(f.path, f.text);
      queries.push(...r.queries);
      unsupported.push(...r.unsupported);
      scan.excluded.push(...r.excluded);
    }
  }
  for (const path of scan.files.filter((f) => f.kind === "code").map((f) => f.path)) d.extract(path);
  d.specializePrisma();
  d.finishPrisma();
  // Read whenever the project depends on Prisma, so a report can say why no model call was tested.
  const setup = await prismaSetup(source, root);
  const prisma = d.prismaCalls.length || setup.versions.length ? setup : undefined;
  // Builder queries were compiled with Crashpad's bundled libraries. They only stand in for the
  // application's SQL when the project uses a compatible version; otherwise they aren't tested.
  const compiled = d.queries.filter((q) => q.compiledWith);
  if (compiled.length) {
    const versions = await projectLibraryVersions(source, root, ["kysely", "drizzle-orm"]);
    for (const q of d.queries) {
      if (!q.compiledWith) {
        queries.push(q);
        continue;
      }
      const [lib, bundled] = q.compiledWith.split(" ") as [string, string];
      const found = versions[lib] ?? [];
      const bad = found.filter((v) => !sameCompileLine(bundled, v.version));
      if (bad.length) {
        unsupported.push({ via: q.via, origin: q.origin, construct: q.sql, reason: `the project uses ${lib} ${bad.map((v) => `${v.version} (${v.from})`).join(", ")}, but Crashpad compiles with ${lib} ${bundled}; across these versions the generated SQL can differ, so the compiled SQL isn't trusted to be the application's` });
        continue;
      }
      q.compiledWith = found.length ? `${lib} ${bundled}; project ${found.map((v) => `${v.version}${v.resolved ? "" : " (declared)"}`).join(", ")}` : `${lib} ${bundled}; project version not found`;
      queries.push(q);
    }
  } else queries.push(...d.queries);
  unsupported.push(...d.unsupported);
  for (const m of d.parseFailures) scan.excluded.push(m);
  let stoppedEarly = scan.stoppedEarly;
  if (queries.length > limits.maxQueries) {
    stoppedEarly = `more than ${limits.maxQueries} queries were found; the first ${limits.maxQueries} are tested`;
    queries.length = limits.maxQueries;
  }
  return { queries, prismaCalls: d.prismaCalls, ...(prisma ? { prisma } : {}), unsupported, excluded: scan.excluded, filesScanned: scan.files.length, stoppedEarly, clients: [...d.clientsSeen].sort(), limits };
}

class Discoverer {
  private source: Source;
  private aliases: PathAliases[];
  private limits: DiscoveryLimits;
  private mods = new Map<string, ModuleInfo>();
  private files = new Set<string>();
  queries: DiscoveredQuery[] = [];
  prismaCalls: PrismaCall[] = [];
  prismaMiddleware: Array<{ where: string; applied: boolean; helper?: string | null }> = [];
  unsupported: UnsupportedQuery[] = [];
  parseFailures: Array<{ path: string; reason: string }> = [];
  clientsSeen = new Set<string>();
  private classifyCache = new Map<string, ClientKind | null>();
  private libs: Record<string, Record<string, unknown>> = {};
  private libVersions: Record<string, string> = {};
  private placeholders: Placeholder[] = [];
  private it: Interpreter;
  private host: Host;
  private mockDbs = new Map<string, unknown>();

  constructor(source: Source, aliases: PathAliases[], limits: DiscoveryLimits) {
    this.source = source;
    this.aliases = aliases;
    this.limits = limits;
    const self = this;
    this.host = {
      placeholders: this.placeholders,
      isLibrary: (v) => isMarkedLib(v),
      resolveFree: (m, name) => self.resolveFree(m, name),
    };
    this.it = new Interpreter(this.host);
  }

  // ------------------------------------------------------------ loading

  async load(code: Array<{ path: string; text: string }>): Promise<void> {
    for (const f of code) this.files.add(f.path);
    await this.loadLibs();
    const queue = code.map((f) => ({ path: f.path, text: f.text as string | null }));
    let extra = 0;
    while (queue.length) {
      const f = queue.shift()!;
      if (this.mods.has(f.path)) continue;
      const t = f.text ?? (await this.source.readFile(f.path));
      if (t === null || t.length > this.limits.maxFileBytes) continue;
      const m = parseModule(f.path, t);
      if (!m.ast) {
        this.parseFailures.push({ path: f.path, reason: `could not be parsed: ${m.parseError}` });
        continue;
      }
      const info = this.analyze(m);
      this.mods.set(f.path, info);
      // Imported project files outside the scanned set (e.g. a schema module in an excluded folder).
      for (const spec of [...[...info.top.values()].filter((b) => b.kind === "import").map((b) => (b as { source: string }).source), ...[...info.exports.values()].filter((e) => "source" in e).map((e) => (e as { source: string }).source), ...info.starExports]) {
        if (!spec.startsWith(".") && !this.aliases.length) continue;
        const r = await this.resolveAsync(spec, f.path);
        if (r && !this.mods.has(r) && !this.files.has(r) && extra < 300) {
          extra++;
          this.files.add(r);
          queue.push({ path: r, text: null });
        }
      }
    }
  }

  private async resolveAsync(spec: string, from: string): Promise<string | null> {
    const hit = resolveImport(spec, from, this.files, this.aliases);
    if (hit) return hit;
    // Not scanned: probe the source for the usual candidates.
    const probe = new Set<string>();
    const dir = from.includes("/") ? from.slice(0, from.lastIndexOf("/")) : ".";
    const bases = spec.startsWith(".") ? [`${dir}/${spec}`] : this.aliases.flatMap((a) => a.paths.filter((p) => (p.wildcard ? spec.startsWith(p.prefix) : spec === p.prefix)).flatMap((p) => p.targets.map((t) => `${a.baseDir}/${t}${p.wildcard ? spec.slice(p.prefix.length) : ""}`)));
    for (const b of bases) {
      const { normalize } = await import("./modules.ts");
      const n = normalize(b).replace(/\.(js|jsx|mjs|cjs)$/, "");
      for (const e of [".ts", ".tsx", ".js", ".mjs", ".cjs", "/index.ts", "/index.js"]) probe.add(n + e);
    }
    for (const p of probe) if ((await this.source.readFile(p)) !== null) return p;
    return null;
  }

  private async loadLibs(): Promise<void> {
    const k = await import("kysely");
    const dorm = await import("drizzle-orm");
    const pgcore = await import("drizzle-orm/pg-core");
    const npg = await import("drizzle-orm/node-postgres");
    this.libVersions.kysely = packageVersion("kysely");
    this.libVersions["drizzle-orm"] = packageVersion("drizzle-orm");
    const dummyDialect = { createAdapter: () => new k.PostgresAdapter(), createDriver: () => new k.DummyDriver(), createIntrospector: (db: any) => new k.PostgresIntrospector(db), createQueryCompiler: () => new k.PostgresQueryCompiler() };
    class CrashpadKysely extends k.Kysely<any> {
      constructor(cfg?: { plugins?: unknown[] }) {
        // A configuration Crashpad can't see could add plugins that change the SQL.
        if (cfg instanceof Placeholder || (cfg as { plugins?: unknown })?.plugins instanceof Placeholder) throw new Unsupported("the Kysely instance's configuration is only known at runtime, so its plugins (which can change the SQL) aren't known");
        if (cfg?.plugins !== undefined && !Array.isArray(cfg.plugins)) throw new Unsupported("the Kysely instance's plugins aren't a list Crashpad can read");
        const plugins = (cfg?.plugins ?? []).map((p) => {
          const name = (p as object)?.constructor?.name;
          if (!name || !KYSELY_PLUGINS.has(name)) throw new Unsupported(`the Kysely instance uses the plugin ${name ?? "(unknown)"}, which can change the SQL in ways Crashpad doesn't model`);
          return p as any;
        });
        super({ dialect: dummyDialect, plugins });
      }
    }
    const wrap = (mod: Record<string, unknown>) => {
      const o: Record<string, unknown> = {};
      for (const [key, v] of Object.entries(mod)) o[key] = markLib(v);
      return markLib(o);
    };
    this.libs.kysely = wrap({ ...k, Kysely: CrashpadKysely });
    this.libs["drizzle-orm"] = wrap(dorm as Record<string, unknown>);
    this.libs["drizzle-orm/pg-core"] = wrap(pgcore as Record<string, unknown>);
    const drizzleFactory = (...args: unknown[]) => {
      // drizzle(client), drizzle(url), drizzle(client, config) or drizzle({ connection, ...config }).
      // A configuration that is only known at runtime may set `casing`, which changes every
      // column name in the SQL, so it is refused rather than assumed absent.
      args.forEach((a, i) => {
        if (a instanceof Placeholder && i > 0) throw new Unsupported(`the Drizzle instance's configuration (${a.expr}) is only known at runtime, so its casing option isn't known`);
      });
      for (const a of args) {
        if (!a || typeof a !== "object" || a instanceof Placeholder) continue;
        const c = (a as { casing?: unknown }).casing;
        if (c instanceof Placeholder) throw new Unsupported(`the Drizzle instance's casing option (${c.expr}) is only known at runtime`);
        if (c !== undefined && c !== "snake_case" && c !== "camelCase") throw new Unsupported(`the Drizzle instance's casing option has a value Crashpad doesn't model (${String(c)})`);
        if ((a as { schema?: unknown }).schema instanceof Placeholder) throw new Unsupported("the Drizzle instance's schema is only known at runtime");
      }
      const cfg = (args.find((a) => a && typeof a === "object" && !Array.isArray(a) && ("schema" in (a as object) || "casing" in (a as object))) ?? {}) as { schema?: Record<string, unknown>; casing?: string };
      const schema = cfg.schema ? Object.fromEntries(Object.entries(cfg.schema).filter(([, v]) => v && typeof v === "object")) : undefined;
      return (npg.drizzle as any).mock({ ...(schema ? { schema } : {}), ...(cfg.casing ? { casing: cfg.casing } : {}) });
    };
    this.libs["drizzle-orm/driver"] = wrap({ drizzle: drizzleFactory });
  }

  private libModule(spec: string): Record<string, unknown> | null {
    if (spec === "kysely") return this.libs.kysely!;
    if (spec === "drizzle-orm") return this.libs["drizzle-orm"]!;
    if (spec === "drizzle-orm/pg-core") return this.libs["drizzle-orm/pg-core"]!;
    if (/^drizzle-orm\/(node-postgres|postgres-js|neon-http|neon-serverless|vercel-postgres|pglite|pg-proxy|xata-http|aws-data-api\/pg|bun-sql)$/.test(spec)) return this.libs["drizzle-orm/driver"]!;
    return null;
  }

  private analyze(m: ParsedModule): ModuleInfo {
    const top = new Map<string, TopBinding>();
    const exports = new Map<string, { local: string } | { source: string; imported: string }>();
    const starExports: string[] = [];
    const reassigned = new Set<string>();
  const changed = new Set<string>(); // objects/arrays mutated in place: their initial value isn't their runtime value
    walkAll(m.ast!, (n) => {
      if (n.type === "AssignmentExpression" && n.left.type === "Identifier") reassigned.add(n.left.name);
      if (n.type === "UpdateExpression" && n.argument.type === "Identifier") reassigned.add(n.argument.name);
      const mutated = mutatedName(n);
      if (mutated) changed.add(mutated);
    });
    const declare = (d: AstNode, kind: string) => {
      const init = d.init ?? null;
      const req = init && init.type === "CallExpression" && init.callee.type === "Identifier" && init.callee.name === "require" && init.arguments[0]?.type === "StringLiteral" ? init.arguments[0].value : null;
      if (d.id.type === "Identifier") {
        if (req) top.set(d.id.name, { kind: "import", source: req, imported: "*" });
        else top.set(d.id.name, { kind: "var", init, mutable: kind !== "const" && reassigned.has(d.id.name), ...(changed.has(d.id.name) ? { changed: true } : {}) });
      } else if (d.id.type === "ObjectPattern") {
        for (const p of d.id.properties) {
          if (p.type !== "ObjectProperty" || p.computed || p.value.type !== "Identifier") continue;
          const key = p.key.name ?? p.key.value;
          if (req) top.set(p.value.name, { kind: "import", source: req, imported: key });
          else top.set(p.value.name, { kind: "var", init, mutable: kind !== "const", pattern: { key } });
        }
      }
    };
    for (const st of m.ast!.program.body as AstNode[]) {
      const decl = st.type === "ExportNamedDeclaration" || st.type === "ExportDefaultDeclaration" ? st.declaration : st;
      if (st.type === "ImportDeclaration") {
        if (st.importKind === "type") continue;
        for (const s of st.specifiers) {
          if (s.importKind === "type") continue;
          const imported = s.type === "ImportDefaultSpecifier" ? "default" : s.type === "ImportNamespaceSpecifier" ? "*" : (s.imported.name ?? s.imported.value);
          top.set(s.local.name, { kind: "import", source: st.source.value, imported });
        }
        continue;
      }
      if (st.type === "ExportAllDeclaration") {
        starExports.push(st.source.value);
        continue;
      }
      if (st.type === "ExportNamedDeclaration" && st.source) {
        for (const s of st.specifiers) exports.set(s.exported.name ?? s.exported.value, { source: st.source.value, imported: s.local?.name ?? "*" });
        continue;
      }
      if (decl?.type === "VariableDeclaration") {
        for (const d of decl.declarations) {
          declare(d, decl.kind);
          if (st.type === "ExportNamedDeclaration" && d.id.type === "Identifier") exports.set(d.id.name, { local: d.id.name });
        }
      } else if (decl?.type === "FunctionDeclaration" && decl.id) {
        top.set(decl.id.name, { kind: "func", node: decl });
        if (st.type !== decl.type) exports.set(st.type === "ExportDefaultDeclaration" ? "default" : decl.id.name, { local: decl.id.name });
      } else if (decl?.type === "ClassDeclaration" && decl.id) {
        top.set(decl.id.name, { kind: "class", node: decl });
        if (st.type !== decl.type) exports.set(st.type === "ExportDefaultDeclaration" ? "default" : decl.id.name, { local: decl.id.name });
      }
      if (st.type === "ExportNamedDeclaration" && !st.declaration) {
        for (const s of st.specifiers) exports.set(s.exported.name ?? s.exported.value, { local: s.local.name });
      }
      if (st.type === "ExportDefaultDeclaration" && st.declaration && !["FunctionDeclaration", "ClassDeclaration"].includes(st.declaration.type)) {
        if (st.declaration.type === "Identifier") exports.set("default", { local: st.declaration.name });
        else {
          top.set("*default*", { kind: "var", init: st.declaration, mutable: false });
          exports.set("default", { local: "*default*" });
        }
      }
      // CommonJS: module.exports = x / { a, b }; exports.a = x
      if (st.type === "ExpressionStatement" && st.expression.type === "AssignmentExpression") {
        const l = st.expression.left;
        const r = st.expression.right;
        const isModExports = l.type === "MemberExpression" && l.object.type === "Identifier" && l.object.name === "module" && l.property.name === "exports";
        if (isModExports && r.type === "Identifier") exports.set("default", { local: r.name });
        else if (isModExports && r.type === "ObjectExpression") {
          for (const p of r.properties) if (p.type === "ObjectProperty" && p.value.type === "Identifier") exports.set(p.key.name ?? p.key.value, { local: p.value.name });
        } else if (l.type === "MemberExpression" && l.object.type === "Identifier" && l.object.name === "exports" && r.type === "Identifier") exports.set(l.property.name, { local: r.name });
      }
    }
    const scope: Scope = { vars: new Map(), parent: null };
    for (const [name, b] of top) {
      if (b.kind === "var") {
        if (b.mutable || b.changed || !b.init) scope.vars.set(name, { kind: "runtime", name });
        else if (b.pattern) scope.vars.set(name, { kind: "const", init: { type: "MemberExpression", object: b.init, property: { type: "Identifier", name: b.pattern.key }, computed: false, start: b.init.start, end: b.init.end } as AstNode, scope, module: m });
        else scope.vars.set(name, { kind: "const", init: b.init, scope, module: m });
      }
    }
    return { m, top, exports, starExports, scope };
  }

  // ------------------------------------------------------------ name resolution

  /** Find the module and local binding an exported name refers to. */
  private resolveExport(path: string, name: string, seen = new Set<string>()): { info: ModuleInfo; local: string } | { lib: Record<string, unknown>; name: string } | null {
    const key = `${path}#${name}`;
    if (seen.has(key)) return null;
    seen.add(key);
    const info = this.mods.get(path);
    if (!info) return null;
    const e = info.exports.get(name);
    if (e && "local" in e) return { info, local: e.local };
    if (e && "source" in e) return this.resolveImportName(e.source, e.imported, path, seen);
    for (const s of info.starExports) {
      const r = this.resolveImportName(s, name, path, seen);
      if (r) return r;
    }
    return null;
  }

  private resolveImportName(spec: string, imported: string, from: string, seen = new Set<string>()): { info: ModuleInfo; local: string } | { lib: Record<string, unknown>; name: string } | null {
    const lib = this.libModule(spec);
    if (lib) return { lib, name: imported };
    const target = resolveImport(spec, from, this.files, this.aliases);
    if (!target) return null;
    if (imported === "*") return { info: this.mods.get(target)!, local: "*" };
    return this.resolveExport(target, imported, seen);
  }

  /** Value of a name for the interpreter: module scope, imports, libraries. */
  resolveFree(m: ParsedModule, name: string): unknown {
    const info = this.mods.get(m.path);
    const b = info?.top.get(name);
    if (!b) return new Runtime(name);
    if (b.kind === "import") {
      const r = this.resolveImportName(b.source, b.imported, m.path);
      if (!r) return new Runtime(name);
      if ("lib" in r) return r.name === "*" || r.name === "default" ? (r.name === "*" ? r.lib : (r.lib.default ?? r.lib)) : r.lib[r.name] ?? new Runtime(name);
      if (!r.info) return new Runtime(name);
      if (r.local === "*") return this.namespace(r.info);
      return this.valueOf(r.info, r.local);
    }
    if (b.kind === "func" || b.kind === "class") return new Runtime(`${name} (application code)`);
    return new Runtime(name);
  }

  private valueOf(info: ModuleInfo, local: string): unknown {
    const client = this.classifyName(info, local);
    if (client?.kind === "drizzle" || client?.kind === "kysely") return this.mockFor(info, local, client);
    if (client?.kind === "prisma" && client.kysely) return markLib({ $kysely: new (this.libs.kysely!.Kysely as new () => unknown)() });
    const sb = info.scope.vars.get(local);
    if (sb) return this.it.evalBinding(sb, local);
    const top = info.top.get(local);
    if (top?.kind === "import") return this.resolveFree(info.m, local);
    return new Runtime(local);
  }

  private namespace(info: ModuleInfo): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const name of info.exports.keys()) {
      try {
        const r = this.resolveExport(info.m.path, name);
        if (!r) continue;
        const v = "lib" in r ? r.lib[r.name] : this.valueOf(r.info, r.local);
        if (!(v instanceof Runtime)) out[name] = v;
      } catch {
        /* an export Crashpad can't evaluate is left out */
      }
    }
    return out;
  }

  private mockFor(info: ModuleInfo, local: string, client: ClientKind): unknown {
    const key = `${info.m.path}#${local}`;
    if (this.mockDbs.has(key)) return this.mockDbs.get(key);
    let db: unknown;
    const c = client as { init: AstNode | null; module: ParsedModule | null };
    if (c.init && c.module) db = this.it.eval(c.init, c.module, this.mods.get(c.module.path)!.scope);
    else db = client.kind === "kysely" ? new (this.libs.kysely!.Kysely as new () => unknown)() : (this.libs["drizzle-orm/driver"]!.drizzle as () => unknown)();
    this.mockDbs.set(key, markLib(db));
    return db;
  }

  // ------------------------------------------------------------ client classification

  private classifyName(info: ModuleInfo, local: string, depth = 0): ClientKind | null {
    const key = `${info.m.path}#${local}`;
    if (this.classifyCache.has(key)) return this.classifyCache.get(key)!;
    this.classifyCache.set(key, null);
    let out: ClientKind | null = null;
    if (depth < 12) {
      const b = info.top.get(local);
      if (b?.kind === "var" && b.init && !b.mutable) out = this.classifyExpr(b.init, info, null, depth + 1);
      else if (b?.kind === "import") {
        const r = this.resolveImportName(b.source, b.imported, info.m.path);
        if (r && !("lib" in r) && r.info && r.local !== "*") out = this.classifyName(r.info, r.local, depth + 1);
      } else if (b?.kind === "func") out = this.wrapperOf(b.node, info, local);
    }
    this.classifyCache.set(key, out);
    return out;
  }

  /** Which client an expression creates or refers to. `scope` resolves function-local names. */
  classifyExpr(e: AstNode, info: ModuleInfo, scope: LocalScope | null, depth = 0): ClientKind | null {
    if (depth > 12) return null;
    switch (e.type) {
      case "TSAsExpression":
      case "TSSatisfiesExpression":
      case "TSNonNullExpression":
      case "ParenthesizedExpression":
      case "AwaitExpression":
        return this.classifyExpr(e.expression ?? e.argument, info, scope, depth + 1);
      case "LogicalExpression":
        return this.classifyExpr(e.right, info, scope, depth + 1) ?? this.classifyExpr(e.left, info, scope, depth + 1);
      case "ConditionalExpression":
        return this.classifyExpr(e.consequent, info, scope, depth + 1) ?? this.classifyExpr(e.alternate, info, scope, depth + 1);
      case "Identifier": {
        const local = scope?.lookup(e.name);
        if (local) return local.client ?? (local.init ? this.classifyExpr(local.init, info, local.scope, depth + 1) : null);
        return this.classifyName(info, e.name, depth + 1);
      }
      case "MemberExpression": {
        // prisma.$kysely (prisma-extension-kysely) is a Kysely instance.
        if (!e.computed && e.property.name === "$kysely") {
          const o = this.classifyExpr(e.object, info, scope, depth + 1);
          if (o?.kind === "prisma" && o.kysely) return { kind: "kysely", init: null, module: null };
        }
        if (e.computed) return null;
        if (e.object.type === "ThisExpression") return this.classifyThisMember(e, info, depth + 1);
        // A property of an object literal: export default { client } / const db = { client: … }.
        const obj = this.objectLiteral(e.object, info, scope, depth + 1);
        if (obj) {
          const name = e.property.name as string;
          const prop = (obj.node.properties as AstNode[]).find((p) => p.type === "ObjectProperty" && !p.computed && (p.key.name ?? p.key.value) === name);
          if (prop) return this.classifyExpr(prop.value, obj.info, obj.scope, depth + 1);
        }
        // globalThis.prisma / global.db patterns are runtime caches; the initializer is elsewhere.
        return null;
      }
      case "NewExpression": {
        const lib = this.libRef(e.callee, info);
        if (lib && lib.source === "pg" && (lib.name === "Pool" || lib.name === "Client")) return this.seen({ kind: "pg" }, info, e);
        if (lib && /(^@prisma\/client$|prisma|\/client$)/.test(lib.source) && lib.name === "PrismaClient") {
          const notes: string[] = [];
          const found: { omit?: unknown } = {};
          const why = prismaOptionsEffect(e.arguments[0], info.m, notes, this.resolver, found);
          for (const n of notes) this.clientsSeen.add(`Prisma Client (${info.m.path}:${e.loc?.start.line ?? 1}): ${n}`);
          const libAt = this.importTarget(lib.source, info.m.path);
          return this.seen(why ? { kind: "prisma", blocked: why, at: info.m.path, lib: libAt } : { kind: "prisma", at: info.m.path, lib: libAt, ...(found.omit ? { omit: found.omit } : {}) }, info, e);
        }
        if (lib && lib.source === "kysely" && lib.name === "Kysely") return this.seen({ kind: "kysely", init: e, module: info.m }, info, e);
        return null;
      }
      case "CallExpression": {
        const lib = this.libRef(e.callee, info);
        if (lib && lib.source === "postgres" && (lib.name === "default" || lib.name === "*")) return this.seen({ kind: "postgres-js" }, info, e);
        // prisma.$extends(kyselyExtension({ kysely: … })) from prisma-extension-kysely: Prisma Client with $kysely.
        if (e.callee.type === "MemberExpression" && e.callee.property.name === "$extends") {
          const recv = this.classifyExpr(e.callee.object, info, scope, depth + 1);
          const arg = e.arguments[0];
          const ext = arg?.type === "CallExpression" ? this.libRef(arg.callee, info) : null;
          if (recv?.kind === "prisma" && ext?.source === "prisma-extension-kysely") return this.seen({ ...recv, kind: "prisma", kysely: true }, info, e);
          // @prisma/extension-read-replicas only routes reads to replica connections; the SQL is the same.
          if (recv?.kind === "prisma" && ext?.source === "@prisma/extension-read-replicas") {
            this.clientsSeen.add(`Prisma Client extended with @prisma/extension-read-replicas (${info.m.path}:${e.loc?.start.line ?? 1}): reads may go to a replica in production; Crashpad runs every call on one database, so replication lag isn't modeled`);
            return { ...recv, readReplicas: true };
          }
          if (recv?.kind === "prisma") {
            const sc = prismaExtensionScope(arg, info.m, this.resolver);
            if ("unreadable" in sc) return { ...recv, blocked: recv.blocked ?? sc.unreadable };
            if (!sc.query.length && !sc.result.length) return recv;
            const desc = [...sc.query.map((q) => `${q.model === "*" ? "every model" : q.model}.${q.ops === "*" ? "*" : `{${q.ops.join(", ")}}`}`), ...sc.result.map((r) => `results of ${r === "*" ? "every model" : r}`)].join(", ");
            this.clientsSeen.add(`Prisma Client extension (${sc.at}) changes ${desc}: those calls aren't run; the client's other calls are`);
            return { ...recv, exts: [...(recv.exts ?? []), sc] };
          }
        }
        // Singleton helpers: remember("db", () => new PrismaClient()), cache(() => new Pool()) …
        // Assumes the helper returns what the function creates; the clients list says so.
        const last = e.arguments[e.arguments.length - 1];
        const isDbLib = !!lib && /^(pg|postgres|kysely|@prisma\/client|drizzle-orm(\/.*)?)$/.test(lib.source);
        if (!isDbLib && e.callee.type === "Identifier" && last && (last.type === "ArrowFunctionExpression" || last.type === "FunctionExpression")) {
          const body = last.body.type === "BlockStatement" ? last.body.body.find((st: AstNode) => st.type === "ReturnStatement")?.argument : last.body;
          if (body) {
            const inner = this.classifyExpr(body, info, scope, depth + 1);
            if (inner) {
              this.clientsSeen.add(`${describe(inner)} created through ${e.callee.name}() (${info.m.path}:${e.loc?.start.line ?? 1}); Crashpad assumes ${e.callee.name}() returns it`);
              return inner;
            }
          }
        }
        if (lib && /^drizzle-orm\//.test(lib.source) && lib.name === "drizzle") return this.seen({ kind: "drizzle", init: e, module: info.m }, info, e);
        // A project function that returns a client: getClient(), createPrisma() …
        if (e.callee.type === "Identifier" && !lib) {
          const fn = this.functionNode(e.callee.name, info, scope);
          if (fn) {
            const c = this.returnedClient(fn.node, fn.info, depth + 1);
            if (c) {
              this.clientsSeen.add(`${describe(c)} returned by ${e.callee.name}() (${fn.info.m.path}:${fn.node.loc?.start.line ?? 1})`);
              return c;
            }
          }
        }
        if (e.callee.type === "MemberExpression") {
          const recv = this.classifyExpr(e.callee.object, info, scope, depth + 1);
          const method = e.callee.property.name;
          if (recv?.kind === "pg" && method === "connect") return { kind: "pg" };
          if (recv?.kind === "kysely" && (method === "withSchema" || method === "withPlugin" || method === "withoutPlugins")) return null;
          // A builder chain (db.selectFrom(…).where(…)) is still that library's builder.
          if (recv && (recv.kind === "kysely" || recv.kind === "drizzle")) return recv;
        }
        return null;
      }
      default:
        return null;
    }
  }

  /** An object literal an expression refers to (a const, an import, a default export), with where it lives. */
  private objectLiteral(e: AstNode, info: ModuleInfo, scope: LocalScope | null, depth: number): { node: AstNode; info: ModuleInfo; scope: LocalScope | null } | null {
    if (depth > 12) return null;
    if (e.type === "ObjectExpression") return { node: e, info, scope };
    if (e.type === "TSAsExpression" || e.type === "TSSatisfiesExpression" || e.type === "ParenthesizedExpression") return this.objectLiteral(e.expression, info, scope, depth + 1);
    if (e.type !== "Identifier") return null;
    const local = scope?.lookup(e.name);
    if (local) return local.init ? this.objectLiteral(local.init, info, local.scope, depth + 1) : null;
    const b = info.top.get(e.name);
    if (b?.kind === "var" && b.init && !b.mutable && !b.changed) return this.objectLiteral(b.init, info, null, depth + 1);
    if (b?.kind === "import") {
      const r = this.resolveImportName(b.source, b.imported, info.m.path);
      if (r && !("lib" in r) && r.info && r.local !== "*") {
        const t = r.info.top.get(r.local);
        if (t?.kind === "var" && t.init && !t.mutable && !t.changed) return this.objectLiteral(t.init, r.info, null, depth + 1);
      }
    }
    return null;
  }

  /** The declaration of a project function called by name (this module, or imported). */
  private functionNode(name: string, info: ModuleInfo, scope: LocalScope | null): { node: AstNode; info: ModuleInfo } | null {
    if (scope?.lookup(name)) return null;
    const fnOf = (b: TopBinding | undefined, i: ModuleInfo): { node: AstNode; info: ModuleInfo } | null => {
      if (b?.kind === "func") return { node: b.node, info: i };
      if (b?.kind === "var" && !b.mutable && b.init && (b.init.type === "ArrowFunctionExpression" || b.init.type === "FunctionExpression")) return { node: b.init, info: i };
      return null;
    };
    const b = info.top.get(name);
    if (b?.kind === "import") {
      const r = this.resolveImportName(b.source, b.imported, info.m.path);
      return r && !("lib" in r) && r.info && r.local !== "*" ? fnOf(r.info.top.get(r.local), r.info) : null;
    }
    return fnOf(b, info);
  }

  /**
   * The client a function returns, read from its return statements with its own local
   * constants. Every return must give a Prisma client (else null); if any path's client is
   * blocked, the result is blocked.
   */
  private returnedClient(fn: AstNode, info: ModuleInfo, depth: number): ClientKind | null {
    if (depth > 12) return null;
    if (fn.body.type !== "BlockStatement") return this.classifyExpr(fn.body, info, null, depth + 1);
    const scope = new LocalScope(null);
    const returns: AstNode[] = [];
    const visit = (n: AstNode | null | undefined): void => {
      if (!n || typeof n !== "object") return;
      if (n !== fn && (n.type === "FunctionDeclaration" || n.type === "FunctionExpression" || n.type === "ArrowFunctionExpression" || n.type === "ClassDeclaration" || n.type === "ObjectMethod" || n.type === "ClassMethod")) return;
      if (n.type === "VariableDeclarator" && n.id?.type === "Identifier") scope.declare(n.id.name, { init: n.init ?? null, scope });
      if (n.type === "ReturnStatement" && n.argument) returns.push(n.argument);
      for (const k of Object.keys(n)) {
        if (k === "loc" || k === "start" || k === "end" || k === "leadingComments" || k === "trailingComments") continue;
        const c = (n as Record<string, unknown>)[k];
        if (Array.isArray(c)) for (const x of c) visit(x as AstNode);
        else if (c && typeof c === "object" && typeof (c as AstNode).type === "string") visit(c as AstNode);
      }
    };
    visit(fn.body);
    if (!returns.length) return null;
    const kinds: Extract<ClientKind, { kind: "prisma" }>[] = [];
    for (const r of returns) {
      const c = this.classifyExpr(r, info, scope, depth + 1);
      if (c?.kind !== "prisma") return null;
      kinds.push(c);
    }
    // Paths that return differently configured clients: blocked if any is, extension scopes united, read
    // replicas if any path uses them, and a global omit only if every path has the same one.
    const blocked = kinds.find((k) => k.blocked)?.blocked;
    const omits = new Set(kinds.map((k) => JSON.stringify(k.omit ?? null)));
    const merged = { ...kinds[0]!, exts: kinds.flatMap((k) => k.exts ?? []), readReplicas: kinds.some((k) => k.readReplicas) };
    if (!merged.exts.length) delete (merged as { exts?: unknown }).exts;
    if (!merged.readReplicas) delete (merged as { readReplicas?: unknown }).readReplicas;
    if (omits.size > 1) return { ...merged, blocked: blocked ?? `the function returns clients with different global omit settings (${fn.loc ? `${info.m.path}:${fn.loc.start.line}` : info.m.path}), so their results can't be shaped like the application's` };
    return blocked ? { ...merged, blocked } : merged;
  }

  /** this.<name> inside a class: a constructor parameter property or a field, typed or initialized as a Prisma client. */
  private classifyThisMember(e: AstNode, info: ModuleInfo, depth: number): ClientKind | null {
    const cls = enclosingClass(info.m.ast, e.start as number);
    if (!cls) return null;
    const name = e.property.name as string;
    for (const member of cls.body.body as AstNode[]) {
      if (member.type === "ClassMethod" && member.kind === "constructor") {
        for (const p of member.params as AstNode[]) {
          if (p.type !== "TSParameterProperty") continue;
          const id = p.parameter.type === "AssignmentPattern" ? p.parameter.left : p.parameter;
          if (id.type !== "Identifier" || id.name !== name) continue;
          const t = id.typeAnnotation?.typeAnnotation;
          if (t?.type === "TSTypeReference" && t.typeName.type === "Identifier") return this.injectedClient(t.typeName.name as string, info, cls, e, depth + 1);
          return null;
        }
      }
      if ((member.type === "ClassProperty" || member.type === "ClassPrivateProperty") && !member.computed && member.key?.name === name) {
        if (member.value) return this.classifyExpr(member.value, info, null, depth + 1);
        const t = member.typeAnnotation?.typeAnnotation;
        if (t?.type === "TSTypeReference" && t.typeName.type === "Identifier") return this.injectedClient(t.typeName.name as string, info, cls, e, depth + 1);
      }
    }
    return null;
  }

  /**
   * The client a dependency injector provides for a parameter typed T: a project class that
   * extends PrismaClient (its super(...) options are checked). Crashpad assumes the injector
   * constructs that class itself (no custom provider); the clients list says so. A parameter
   * typed PrismaClient itself is created somewhere Crashpad can't see, so its calls are blocked.
   */
  private injectedClient(typeName: string, info: ModuleInfo, cls: AstNode, at: AstNode, depth: number): ClientKind | null {
    if (depth > 12) return null;
    let b = info.top.get(typeName);
    let where = info;
    if (b?.kind === "import") {
      if (/(^@prisma\/client$|prisma|\/client$)/.test(b.source) && b.imported === "PrismaClient") return { kind: "prisma", blocked: `the Prisma client is provided by dependency injection as PrismaClient (${info.m.path}:${at.loc?.start.line ?? 1}); Crashpad can't see how it's created, so its model calls aren't run`, at: info.m.path };
      const r = this.resolveImportName(b.source, b.imported, info.m.path);
      if (!r || "lib" in r || !r.info || r.local === "*") return null;
      where = r.info;
      b = r.info.top.get(r.local);
    }
    if (b?.kind !== "class") return null;
    const decl = b.node;
    const sup = decl.superClass;
    if (!sup) return null;
    const lib = this.libRef(sup, where);
    if (!(lib && /(^@prisma\/client$|prisma|\/client$)/.test(lib.source) && lib.name === "PrismaClient")) {
      return sup.type === "Identifier" ? this.injectedClient(sup.name as string, where, cls, at, depth + 1) : null;
    }
    const ctor = (decl.body.body as AstNode[]).find((m) => m.type === "ClassMethod" && m.kind === "constructor");
    let superCall: AstNode | null = null;
    if (ctor) walkAll(ctor.body, (n) => {
      if (!superCall && n.type === "CallExpression" && n.callee.type === "Super") superCall = n;
    });
    const notes: string[] = [];
    const found: { omit?: unknown } = {};
    const why = superCall ? prismaOptionsEffect((superCall as AstNode).arguments[0], where.m, notes, this.resolver, found) : null;
    const owner = cls.id?.name ?? "a class";
    // One line per injected client class (see finishPrisma), not one per class it's injected into.
    const key = `${where.m.path}:${decl.loc?.start.line ?? 1}`;
    const inj = this.injections.get(key) ?? { name: decl.id.name as string, at: key, owners: new Set<string>(), notes };
    inj.owners.add(owner);
    this.injections.set(key, inj);
    const libAt = this.importTarget(lib.source, where.m.path);
    return why ? { kind: "prisma", blocked: why, at: where.m.path, lib: libAt } : { kind: "prisma", at: where.m.path, lib: libAt, ...(found.omit ? { omit: found.omit } : {}) };
  }

  /**
   * Where an import specifier points, without requiring the file to exist (generated clients
   * usually aren't committed): a package name as is, a relative path normalized against the
   * importing file, an alias through the first matching tsconfig path.
   */
  private importTarget(spec: string, from: string): string {
    if (spec.startsWith(".")) return normalize(`${from.includes("/") ? from.slice(0, from.lastIndexOf("/")) : "."}/${spec}`);
    for (const a of this.aliases) {
      for (const p of a.paths) {
        if (p.wildcard ? spec.startsWith(p.prefix) : spec === p.prefix) return normalize(`${a.baseDir}/${p.targets[0] ?? ""}${p.wildcard ? spec.slice(p.prefix.length) : ""}`);
      }
    }
    return spec;
  }

  /** Cross-module lookups for the PrismaClient option checks (see OptionResolver). */
  readonly resolver: OptionResolver = {
    valueOf: (name, m) => this.optionValueOf(name, m, 0),
    callResult: (call, m) => {
      const info = this.mods.get(m.path);
      if (!info || call.callee?.type !== "Identifier") return null;
      const fn = this.functionNode(call.callee.name as string, info, null);
      if (!fn) return null;
      const f = fn.node;
      if (f.body.type !== "BlockStatement") return { node: f.body, m: fn.info.m };
      const returns = ownReturns(f);
      // More than one return isn't followed.
      return returns.length === 1 ? { node: returns[0]!, m: fn.info.m } : null;
    },
    isPoolClass: (callee, m) => this.isPoolClass(callee, m, 0),
  };

  private optionValueOf(name: string, m: ParsedModule, depth: number): { node: AstNode; m: ParsedModule } | null {
    if (depth > 8) return null;
    const init = findConstInit(m, name);
    if (init) return { node: init, m };
    // const { adapter } = createAdapter() / const { a } = obj
    let found: { node: AstNode; m: ParsedModule } | null = null;
    if (m.ast) walkAll(m.ast, (n) => {
      if (found || n.type !== "VariableDeclarator" || n.id?.type !== "ObjectPattern" || !n.init) return;
      for (const p of n.id.properties as AstNode[]) {
        if (p.type !== "ObjectProperty" || p.value?.type !== "Identifier" || p.value.name !== name) continue;
        const key = (p.key.name ?? p.key.value) as string;
        const src = deref(n.init, m, this.resolver);
        if (src?.node.type !== "ObjectExpression") return;
        const prop = (src.node.properties as AstNode[]).find((q) => q.type === "ObjectProperty" && !q.computed && (q.key.name ?? q.key.value) === key);
        if (prop) found = { node: prop.shorthand ? prop.key : prop.value, m: src.m };
        return;
      }
    });
    if (found) return found;
    const info = this.mods.get(m.path);
    const b = info?.top.get(name);
    if (b?.kind === "import") {
      const r = this.resolveImportName(b.source, b.imported, m.path);
      if (r && !("lib" in r) && r.info && r.local !== "*") return this.optionValueOf(r.local, r.info.m, depth + 1);
    }
    return null;
  }

  private isPoolClass(callee: AstNode, m: ParsedModule, depth: number): boolean {
    if (depth > 6) return false;
    const info = this.mods.get(m.path);
    if (!info) return false;
    const lib = this.libRef(callee, info);
    if (lib) return lib.source === "pg" && lib.name === "Pool";
    if (callee.type !== "Identifier") return false;
    const b = info.top.get(callee.name as string);
    if (b?.kind === "class") return !!b.node.superClass && this.isPoolClass(b.node.superClass, m, depth + 1);
    return false;
  }

  private seen(c: ClientKind, info: ModuleInfo, e: AstNode): ClientKind {
    this.clientsSeen.add(`${describe(c)} (${info.m.path}:${e.loc?.start.line ?? 1})`);
    return c;
  }

  /** `import { Pool } from "pg"` / `import pg from "pg"; new pg.Pool()` → { source: "pg", name: "Pool" }. */
  private libRef(callee: AstNode, info: ModuleInfo): { source: string; name: string } | null {
    if (callee.type === "Identifier") {
      const b = info.top.get(callee.name);
      if (b?.kind === "import") return { source: b.source, name: b.imported };
      return null;
    }
    if (callee.type === "MemberExpression" && callee.object.type === "Identifier") {
      const b = info.top.get(callee.object.name);
      if (b?.kind === "import" && (b.imported === "default" || b.imported === "*")) return { source: b.source, name: callee.property.name };
    }
    return null;
  }

  /** A function that passes its arguments straight to a pg client's query(text, values). */
  private wrapperOf(fn: AstNode, info: ModuleInfo, name: string): ClientKind | null {
    const params = (fn.params as AstNode[]).map((p) => (p.type === "Identifier" ? p.name : p.type === "AssignmentPattern" && p.left.type === "Identifier" ? p.left.name : null));
    let found: ClientKind | null = null;
    walkAll(fn.body, (n) => {
      if (found || n.type !== "CallExpression" || n.callee.type !== "MemberExpression" || n.callee.property.name !== "query") return;
      const recv = this.classifyExpr(n.callee.object, info, null);
      if (recv?.kind !== "pg") return;
      const a0 = n.arguments[0];
      const a1 = n.arguments[1];
      const textArg = a0?.type === "Identifier" ? params.indexOf(a0.name) : -1;
      if (textArg < 0) return;
      const valuesArg = a1?.type === "Identifier" ? params.indexOf(a1.name) : -1;
      found = { kind: "pg-wrapper", textArg, valuesArg: valuesArg >= 0 ? valuesArg : null, via: name };
      if (name !== "(wrapper)") this.clientsSeen.add(`node-postgres query wrapper ${name}() (${info.m.path}:${fn.loc?.start.line ?? 1})`);
    });
    return found;
  }

  // ------------------------------------------------------------ extraction

  extract(path: string, collect?: (n: AstNode, info: ModuleInfo, s: LocalScope, is: Scope) => void): void {
    const info = this.mods.get(path);
    if (!info) return;
    const visit = (n: AstNode, scope: LocalScope, interp: Scope, ancestors: AstNode[]) => {
      if (!n || typeof n !== "object") return;
      let s = scope;
      let is = interp;
      if (isFunction(n)) {
        s = new LocalScope(scope);
        is = { vars: new Map(), parent: interp };
        for (const p of n.params as AstNode[]) bindParam(s, is, p);
        const parent = ancestors[ancestors.length - 1];
        // Callback of client.transaction(...) / $transaction(...): its first parameter is the same client.
        if (parent?.type === "CallExpression" && parent.callee.type === "MemberExpression" && /^(\$?transaction|execute|begin)$/.test(parent.callee.property.name ?? "")) {
          const recv = this.chainClient(parent.callee.object, info, scope);
          const p0 = (n.params as AstNode[])[0];
          if (recv && p0?.type === "Identifier") {
            s.declare(p0.name, { init: null, scope: s, client: recv.client.kind === "pg-wrapper" ? { kind: "pg" } : recv.client.kind === "prisma" ? { ...recv.client, tx: true } : recv.client });
            if (recv.client.kind === "drizzle" || recv.client.kind === "kysely") {
              try {
                is.vars.set(p0.name, { kind: "value", value: this.it.eval(recv.root, info.m, interp) });
              } catch {
                /* left as a runtime value: its chains are reported */
              }
            }
          }
        }
      }
      // Module-level names are resolved by the module analysis (imports, exports, require).
      if (n.type === "BlockStatement") {
        s = new LocalScope(s);
        is = { vars: new Map(), parent: is };
        hoist(n.body, s, is, info.m);
      }
      if (collect) collect(n, info, s, is);
      else if (n.type === "CallExpression" || n.type === "TaggedTemplateExpression" || n.type === "OptionalCallExpression") {
        if (this.site(n, info, s, is, ancestors)) return;
      }
      for (const key of Object.keys(n)) {
        if (key === "loc" || key === "leadingComments" || key === "trailingComments" || key === "innerComments" || key === "extra") continue;
        const v = n[key];
        if (Array.isArray(v)) for (const c of v) visit(c, s, is, [...ancestors, n]);
        else if (v && typeof v === "object" && typeof v.type === "string") visit(v, s, is, [...ancestors, n]);
      }
    };
    visit(info.m.ast!.program, new LocalScope(null), info.scope, []);
  }

  /** The root identifier of a member/call chain and the client it refers to. */
  private chainClient(e: AstNode, info: ModuleInfo, scope: LocalScope): { root: AstNode; client: ClientKind } | null {
    let cur = e;
    while (cur) {
      if (cur.type === "CallExpression" || cur.type === "OptionalCallExpression") cur = cur.callee;
      else if (cur.type === "MemberExpression" || cur.type === "OptionalMemberExpression") cur = cur.object;
      else if (cur.type === "TaggedTemplateExpression") cur = cur.tag;
      else if (["TSNonNullExpression", "TSAsExpression", "ParenthesizedExpression", "AwaitExpression"].includes(cur.type)) cur = cur.expression ?? cur.argument;
      else break;
    }
    if (cur?.type === "Identifier") {
      const client = this.classifyExpr(cur, info, scope);
      if (client) return { root: cur, client };
    }
    // The client may be a property: prisma.client.user.findMany() (an exported object holding
    // the client) or this.prisma.user.findMany() (a class member, e.g. injected by NestJS).
    if (cur?.type !== "Identifier" && cur?.type !== "ThisExpression") return null;
    const members: AstNode[] = [];
    for (let x: AstNode | undefined = e; x; ) {
      if (x.type === "MemberExpression" && !x.computed) members.push(x);
      if (x.type === "CallExpression" || x.type === "OptionalCallExpression") x = x.callee;
      else if (x.type === "MemberExpression" || x.type === "OptionalMemberExpression") x = x.object;
      else if (["TSNonNullExpression", "TSAsExpression", "ParenthesizedExpression", "AwaitExpression"].includes(x.type)) x = x.expression ?? x.argument;
      else break;
    }
    for (const mem of members.reverse()) {
      if (mem.object.type !== "Identifier" && mem.object.type !== "ThisExpression") return null; // one level only
      const client = this.classifyExpr(mem, info, scope);
      if (client) return { root: mem, client };
      break;
    }
    return null;
  }

  /** Handle a call/tag site. Returns true when the whole subtree was consumed. */
  private site(n: AstNode, info: ModuleInfo, scope: LocalScope, interp: Scope, ancestors: AstNode[]): boolean {
    const m = info.m;
    const parent = ancestors[ancestors.length - 1];
    // Only the top of a chain: `a.b().c()` is handled once, at `.c()`.
    if (parent && (parent.type === "MemberExpression" || parent.type === "OptionalMemberExpression") && parent.object === n) return false;
    const callee = n.type === "TaggedTemplateExpression" ? n.tag : n.callee;

    // Kysely raw: sql`...`.execute(db)
    if (n.type === "CallExpression" && callee.type === "MemberExpression" && callee.property.name === "execute" && callee.object.type === "TaggedTemplateExpression") {
      const tagLib = this.libRef(callee.object.tag.type === "TSInstantiationExpression" ? callee.object.tag.expression : callee.object.tag, info);
      if (tagLib?.source === "kysely" && tagLib.name === "sql") {
        this.compileWith(n, m, "kysely-sql", () => {
          const raw = this.it.eval(callee.object, m, interp) as { compile: (db: unknown) => { sql: string; parameters: readonly unknown[] } };
          const db = this.it.eval(n.arguments[0], m, interp);
          return raw.compile(db);
        });
        return true;
      }
    }

    if (n.type === "CallExpression" && callee.type === "MemberExpression" && !callee.computed && callee.property.name === "$use") this.middlewareSite(n, info, scope, ancestors);
    const chain = this.chainClient(callee, info, scope);
    if (!chain) {
      this.unrecognized(n, m);
      return false;
    }
    const c = chain.client;
    switch (c.kind) {
      case "pg": {
        if (n.type !== "CallExpression" || callee.type !== "MemberExpression" || callee.property.name !== "query" || callee.object !== chain.root) return false;
        // Inside a query wrapper the text is the wrapper's parameter: its call sites are the queries.
        const fnNode = [...ancestors].reverse().find(isFunction);
        if (fnNode && n.arguments[0]?.type === "Identifier" && this.wrapperOf(fnNode, info, "(wrapper)")) return true;
        this.rawCall(n, m, interp, "pg", 0, 1);
        return true;
      }
      case "pg-wrapper": {
        if (n.type !== "CallExpression" || callee !== chain.root) return false;
        this.rawCall(n, m, interp, "pg", c.textArg, c.valuesArg);
        return true;
      }
      case "postgres-js": {
        if (n.type === "TaggedTemplateExpression" && callee === chain.root) {
          this.template(n, m, interp, "postgres-js");
          return true;
        }
        if (n.type === "CallExpression" && callee.type === "MemberExpression" && callee.property.name === "unsafe" && callee.object === chain.root) {
          this.rawCall(n, m, interp, "postgres-js", 0, 1);
          return true;
        }
        return false;
      }
      case "prisma": {
        const prop = callee.type === "MemberExpression" ? callee.property.name : null;
        if (n.type === "CallExpression" && prop && (KYSELY_TERMINALS.has(prop) || prop === "compile") && chainHas(callee.object, "$kysely")) {
          if (!c.kysely) {
            this.unsupported.push({ via: "kysely-builder", origin: loc(m, n), construct: text(m, n), reason: "a $kysely chain on a Prisma client Crashpad didn't see extended with prisma-extension-kysely" });
            return true;
          }
          this.compileWith(n, m, "kysely-builder", () => {
            const b = this.it.eval(callee.object, m, interp) as { compile?: () => { sql: string; parameters: readonly unknown[] } };
            if (!b || typeof b.compile !== "function") throw new Unsupported("this chain doesn't end in a Kysely query");
            return b.compile();
          });
          return true;
        }
        if (n.type === "TaggedTemplateExpression" && (prop === "$queryRaw" || prop === "$executeRaw") && callee.object === chain.root) {
          this.template(n, m, interp, "prisma-raw");
          return true;
        }
        if (n.type === "CallExpression" && (prop === "$queryRawUnsafe" || prop === "$executeRawUnsafe") && callee.object === chain.root) {
          this.rawCall(n, m, interp, "prisma-raw", 0, "rest");
          return true;
        }
        if (n.type === "CallExpression" && (prop === "$queryRaw" || prop === "$executeRaw")) {
          this.unsupported.push({ via: "prisma-raw", origin: loc(m, n), construct: text(m, n), reason: "Prisma.sql/Prisma.join fragments passed to $queryRaw are composed at runtime; only inline $queryRaw`...` templates are resolved" });
          return true;
        }
        if (n.type === "CallExpression" && prop && PRISMA_MODEL_OPS[prop] && callee.object.type === "MemberExpression" && callee.object.object === chain.root) {
          this.prismaModelCall(n, m, interp, callee.object, prop, c, ancestors);
          return true;
        }
        return false;
      }
      case "kysely": {
        if (n.type !== "CallExpression" || callee.type !== "MemberExpression") return false;
        const prop = callee.property.name;
        if (prop === "transaction" || prop === "connection") return false;
        if (KYSELY_TERMINALS.has(prop) || prop === "compile") {
          this.compileWith(n, m, "kysely-builder", () => {
            const b = this.it.eval(callee.object, m, interp) as { compile?: () => { sql: string; parameters: readonly unknown[] } };
            if (!b || typeof b.compile !== "function") throw new Unsupported("this chain doesn't end in a Kysely query");
            return b.compile();
          });
          return true;
        }
        if (this.storedChain(parent)) {
          if (!this.constDeclarator(ancestors)) this.unsupported.push({ via: "kysely-builder", origin: loc(m, n), construct: text(m, n), reason: "the query is built in several steps (stored in a variable and extended later); Crashpad resolves single-expression chains and unmodified const builders only" });
          return true;
        }
        return false;
      }
      case "drizzle": {
        if (n.type !== "CallExpression" || callee.type !== "MemberExpression") return false;
        const prop = callee.property.name;
        if (prop === "transaction") return false;
        // db.execute(sql`...`)
        if (prop === "execute" && callee.object === chain.root) {
          this.compileWith(n, m, "drizzle-sql", () => {
            const db = this.it.eval(callee.object, m, interp) as { dialect?: { sqlToQuery: (s: unknown) => { sql: string; params: unknown[] } } };
            const s = this.it.eval(n.arguments[0], m, interp) as { getSQL?: () => unknown };
            if (!s || typeof s.getSQL !== "function") throw new Unsupported("db.execute() receives something that isn't a Drizzle sql`` template");
            const dialect = (db as any).dialect ?? (db as any)._?.dialect ?? new (this.libs["drizzle-orm/pg-core"]!.PgDialect as new () => any)();
            const q = dialect.sqlToQuery(s.getSQL());
            return { sql: q.sql, parameters: q.params };
          });
          return true;
        }
        const relational = callee.object.type === "MemberExpression" && callee.object.object.type === "MemberExpression" && callee.object.object.property.name === "query";
        const terminal = DRIZZLE_TERMINALS.has(prop);
        const executed = terminal || this.awaitedOrReturned(ancestors);
        if (!executed) {
          if (this.storedChain(parent) && !this.constDeclarator(ancestors)) this.unsupported.push({ via: "drizzle-builder", origin: loc(m, n), construct: text(m, n), reason: "the query is built in several steps (stored in a variable and extended later); Crashpad resolves single-expression chains and unmodified const builders only" });
          return this.storedChain(parent);
        }
        const via: QueryVia = "drizzle-builder";
        this.compileWith(n, m, via, () => {
          const target = terminal ? callee.object : n;
          const b = this.it.eval(target, m, interp) as { toSQL?: () => { sql: string; params: unknown[] } };
          if (!b || typeof b.toSQL !== "function") throw new Unsupported(relational ? "a relational query Crashpad couldn't build (the schema passed to drizzle() wasn't resolved)" : "this chain doesn't end in a Drizzle query");
          const q = b.toSQL();
          return { sql: q.sql, parameters: q.params };
        }, relational ? "drizzle-relational" : undefined);
        return true;
      }
    }
    return false;
  }

  /** The chain is the initializer of a `const` declaration (resolved where it is executed). */
  private constDeclarator(ancestors: AstNode[]): boolean {
    const d = ancestors[ancestors.length - 1];
    const decl = ancestors[ancestors.length - 2];
    return d?.type === "VariableDeclarator" && decl?.type === "VariableDeclaration" && decl.kind === "const";
  }

  private storedChain(parent: AstNode | undefined): boolean {
    return !!parent && (parent.type === "VariableDeclarator" || parent.type === "AssignmentExpression");
  }

  private awaitedOrReturned(ancestors: AstNode[]): boolean {
    for (let i = ancestors.length - 1; i >= 0; i--) {
      const a = ancestors[i]!;
      if (a.type === "AwaitExpression" || a.type === "ReturnStatement") return true;
      if (a.type === "ArrowFunctionExpression") return a.body === ancestors[i + 1] || (i + 1 === ancestors.length);
      if (["TSAsExpression", "TSNonNullExpression", "ParenthesizedExpression", "ArrayExpression", "SpreadElement"].includes(a.type)) continue;
      if (a.type === "CallExpression" && a.callee.type === "MemberExpression" && a.callee.object.type === "Identifier" && a.callee.object.name === "Promise") continue;
      return false;
    }
    return false;
  }

  /** client.query(text, values) and wrappers. */
  private rawCall(n: AstNode, m: ParsedModule, interp: Scope, via: QueryVia, textArg: number, valuesArg: number | null | "rest"): void {
    const a = n.arguments[textArg];
    if (!a) return;
    let textNode = a;
    let valuesNode: AstNode | null = valuesArg === "rest" ? null : valuesArg !== null ? n.arguments[valuesArg] ?? null : null;
    // { text, values } config object
    if (a.type === "ObjectExpression") {
      const get = (k: string) => a.properties.find((p: AstNode) => p.type === "ObjectProperty" && (p.key.name ?? p.key.value) === k)?.value;
      textNode = get("text");
      valuesNode = get("values") ?? valuesNode;
      if (!textNode) {
        this.unsupported.push({ via, origin: loc(m, n), construct: text(m, n), reason: "the query config object has no literal text property" });
        return;
      }
    }
    let sqlText: unknown;
    try {
      sqlText = this.it.eval(textNode, m, interp);
    } catch (err) {
      this.unsupported.push({ via, origin: loc(m, n), construct: text(m, n), reason: `the SQL text isn't known before runtime: ${(err as Error).message}` });
      return;
    }
    if (typeof sqlText !== "string") {
      this.unsupported.push({ via, origin: loc(m, n), construct: text(m, n), reason: sqlText instanceof Runtime ? `the SQL text is built at runtime (${sqlText.expr})` : "the SQL text isn't a string Crashpad can read" });
      return;
    }
    let params: ParamSlot[] | null = [];
    if (valuesArg === "rest") params = n.arguments.slice(textArg + 1).map((x: AstNode) => this.slot(x, m, interp));
    else if (valuesNode) {
      if (valuesNode.type === "ArrayExpression" && !valuesNode.elements.some((e: AstNode | null) => !e || e.type === "SpreadElement")) params = valuesNode.elements.map((x: AstNode) => this.slot(x, m, interp));
      else params = null; // a values array built at runtime
    }
    this.addSql(n, m, via, sqlText, params, undefined, valuesNode ? text(m, valuesNode) : null);
  }

  /** A Prisma model call: reconstruct its arguments; Prisma's engine builds the SQL when it runs. */
  private prismaModelCall(n: AstNode, m: ParsedModule, interp: Scope, modelExpr: AstNode, action: string, c: Extract<ClientKind, { kind: "prisma" }>, ancestors: AstNode[] = []): void {
    const origin = loc(m, n);
    const category = PRISMA_MODEL_OPS[action]!;
    const construct = text(m, n);
    if (modelExpr.computed || !modelExpr.property?.name) {
      this.unsupported.push({ via: "prisma-model", origin, construct, category, reason: "the model is chosen at runtime (client[model]…)" });
      return;
    }
    const model = modelExpr.property.name as string;
    if (c.blocked) {
      this.unsupported.push({ via: "prisma-model", origin, construct, category, reason: c.blocked });
      return;
    }
    // Query and result extensions apply to the models and operations they name (query extensions
    // only to top-level operations); a call they cover isn't run, the others are.
    const covering = (c.exts ?? []).find((x) => x.query.some((q) => covers(q, model, action)) || x.result.some((r) => r === "*" || r === model));
    if (covering) {
      const kind = covering.query.some((q) => covers(q, model, action)) ? "query" : "result";
      this.unsupported.push({ via: "prisma-model", origin, construct, category, reason: `a Prisma Client extension with a ${kind} component (${covering.at}) ${kind === "query" ? "rewrites" : "changes the results of"} ${model}.${action} at runtime, so it isn't run` });
      return;
    }
    const a0 = n.arguments[0];
    if (n.arguments.length > 1 || a0?.type === "SpreadElement") {
      this.unsupported.push({ via: "prisma-model", origin, construct, category, reason: "the call passes more than one argument or spreads its arguments" });
      return;
    }
    const id = `prisma-model:${origin.path}:${origin.line}:${origin.column}`;
    const base = { origin, model, action, category, construct, c };
    const outcome = this.buildPrismaCall(base, id, a0, m, interp, null);
    // Arguments built from the enclosing function's parameters: specialized per caller later (specializePrisma).
    const fnIdx = ancestors.map((x) => isFunction(x)).lastIndexOf(true);
    const fn = fnIdx >= 0 ? ancestors[fnIdx]! : null;
    const decl = fnIdx > 0 ? ancestors[fnIdx - 1] : undefined;
    const fnName: string | null = fn ? (fn.type === "FunctionDeclaration" ? (fn.id?.name ?? null) : decl?.type === "VariableDeclarator" && decl.id?.type === "Identifier" ? (decl.id.name as string) : null) : null;
    const params = fn ? paramNames(fn) : [];
    const dependsOnParams = !!fnName && params.length > 0 && (outcome.kind === "unsupported" ? params.some((p) => new RegExp(`\\b${p.replace(/\$/g, "\\$")}\\b`).test(outcome.entry.reason)) : outcome.entries.some((e) => objectFromParam(e.args as Record<string, unknown>, params)));
    if (dependsOnParams) this.pendingSpecial.push({ fn: fn!, fnName: fnName!, params, info: this.mods.get(m.path)!, interp, a0, m, id, base, outcome });
  }

  /** Reconstruct one call's arguments in `scope`, as a call, its variants, or an unsupported entry (recorded). */
  private buildPrismaCall(
    b: { origin: SourceLoc; model: string; action: string; category: "read" | "write"; construct: string; c: Extract<ClientKind, { kind: "prisma" }> },
    id: string,
    a0: AstNode | undefined,
    m: ParsedModule,
    scope: Scope,
    from: string | null,
  ): { kind: "calls"; entries: PrismaCall[] } | { kind: "unsupported"; entry: UnsupportedQuery } {
    const { origin, model, action, category, construct, c } = b;
    const make = (args: Record<string, unknown>, runtime: string[], suffix: string, variant?: { index: number; of: number; choices: string }): PrismaCall => ({ id: `${id}${suffix}`, origin, model, action, args, category, runtime, inTransactionCallback: !!c.tx, ...(c.at ? { clientAt: c.at } : {}), ...(c.lib ? { clientImport: c.lib } : {}), ...(c.omit ? { omit: c.omit } : {}), ...(c.exts?.length ? { exts: c.exts.map((x) => ({ at: x.at, query: x.query })) } : {}), ...(c.readReplicas ? { readReplicas: true } : {}), ...(variant ? { variant } : {}), key: `${model}.${action}:${canonicalJson(args)}`, construct });
    const evalArgs = (choices: boolean[] | null): { args: Record<string, unknown>; runtime: string[] } => {
      const runtime: string[] = [];
      let evaluated: unknown = {};
      this.it.opaqueCalls = true;
      this.it.choices = choices;
      try {
        if (a0) evaluated = this.it.eval(a0, m, scope);
      } finally {
        this.it.opaqueCalls = false;
        this.it.choices = null;
      }
      const args = encodePrismaArgs(evaluated, runtime, "");
      if (args === null || typeof args !== "object" || Array.isArray(args) || isRuntimeMarker(args)) throw new Unsupported(`the whole argument (${a0 ? text(m, a0) : "none"}) is only known at runtime`);
      return { args: args as Record<string, unknown>, runtime };
    };
    try {
      const r = evalArgs(null);
      const entry = make(r.args, r.runtime, "", from ? { index: 1, of: 1, choices: from } : undefined);
      this.prismaCalls.push(entry);
      return { kind: "calls", entries: [entry] };
    } catch (err) {
      if (!(err instanceof Unsupported)) throw err;
      // Runtime choices between query parts: each combination is a query the application can
      // send, so each is run as a variant (at most MAX_VARIANTS per call site).
      const variants = this.variantsOf(evalArgs);
      if (Array.isArray(variants) && variants.length > 1) {
        const entries = variants.map((v, i) => make(v.args, v.runtime, `#v${i + 1}`, { index: i + 1, of: variants.length, choices: from ? `${from}; ${v.choices}` : v.choices }));
        this.prismaCalls.push(...entries);
        return { kind: "calls", entries };
      }
      const why = variants === "too-many" ? `it chooses between query parts at runtime in more than ${MAX_VARIANTS} combinations` : err.message;
      const entry: UnsupportedQuery = { via: "prisma-model", origin, construct, category, reason: `the call's arguments can't be reconstructed before runtime: ${why}` };
      this.unsupported.push(entry);
      return { kind: "unsupported", entry };
    }
  }

  injections = new Map<string, { name: string; at: string; owners: Set<string>; notes: string[] }>();

  pendingSpecial: {
    fn: AstNode;
    fnName: string;
    params: string[];
    info: ModuleInfo;
    interp: Scope;
    a0: AstNode | undefined;
    m: ParsedModule;
    id: string;
    base: Parameters<Discoverer["buildPrismaCall"]>[0];
    outcome: { kind: "calls"; entries: PrismaCall[] } | { kind: "unsupported"; entry: UnsupportedQuery };
  }[] = [];

  /**
   * Helper-built arguments, bounded: a Prisma call whose arguments come from its function's
   * parameters is reconstructed once per direct call of that function (at most
   * MAX_CALLERS), with the parameters bound to that call's arguments. Each caller gives a
   * labeled variant. Locals the function derives from its parameters aren't re-derived.
   * When no caller passes arguments Crashpad can reconstruct, the call stays as it was.
   */
  specializePrisma(): void {
    if (!this.pendingSpecial.length) return;
    const targets = new Map<AstNode, { at: string; values: unknown[] }[]>();
    for (const p of this.pendingSpecial) targets.set(p.fn, []);
    const names = [...new Set(this.pendingSpecial.map((p) => p.fnName))];
    const re = new RegExp(`\\b(${names.map((x) => x.replace(/\$/g, "\\$")).join("|")})\\s*\\(`);
    for (const info of this.mods.values()) {
      if (!re.test(info.m.text)) continue;
      this.extract(info.m.path, (n, inf, s, is) => {
        if (n.type !== "CallExpression" || n.callee.type !== "Identifier" || !names.includes(n.callee.name)) return;
        const fn = this.functionNode(n.callee.name as string, inf, s);
        const list = fn ? targets.get(fn.node) : undefined;
        if (!list) return;
        const values = (n.arguments as AstNode[]).map((a) => {
          if (a.type === "SpreadElement") return new Runtime(text(inf.m, a));
          this.it.opaqueCalls = true;
          try {
            return this.it.eval(a, inf.m, is);
          } catch {
            return new Runtime(text(inf.m, a));
          } finally {
            this.it.opaqueCalls = false;
          }
        });
        list.push({ at: `${inf.m.path}:${n.loc?.start.line ?? 1}`, values });
      });
    }
    for (const p of this.pendingSpecial) {
      const callers = targets.get(p.fn) ?? [];
      const note = (why: string) => {
        if (p.outcome.kind === "unsupported") p.outcome.entry.reason += `; ${why}`;
      };
      if (!callers.length) {
        note(`its arguments come from ${p.fnName}()'s parameters, and Crashpad found no direct call of ${p.fnName}()`);
        continue;
      }
      if (callers.length > MAX_CALLERS) {
        note(`its arguments come from ${p.fnName}()'s parameters, which has ${callers.length} direct calls (more than ${MAX_CALLERS} aren't followed)`);
        continue;
      }
      const made: PrismaCall[] = [];
      const savedCalls = this.prismaCalls.length;
      const savedUns = this.unsupported.length;
      callers.forEach((call, k) => {
        const scope: Scope = { vars: new Map(), parent: p.interp };
        bindArgs(p.fn, call.values, scope, (d) => {
          this.it.opaqueCalls = true;
          try {
            return this.it.eval(d, p.m, p.interp);
          } catch {
            return new Runtime(text(p.m, d));
          } finally {
            this.it.opaqueCalls = false;
          }
        });
        const out = this.buildPrismaCall(p.base, `${p.id}#c${k + 1}`, p.a0, p.m, scope, `arguments from the call of ${p.fnName}() at ${call.at}`);
        // A caller that passes a runtime object for a whole filter or data argument doesn't help: skip it.
        if (out.kind === "calls" && !out.entries.some((e) => objectFromParam(e.args as Record<string, unknown>, null))) made.push(...out.entries);
      });
      // Only the specialized calls are kept from this attempt; failed callers aren't separate entries.
      this.prismaCalls.length = savedCalls;
      this.unsupported.length = savedUns;
      if (!made.length) {
        note(`its arguments come from ${p.fnName}()'s parameters, and none of its ${callers.length} direct call(s) passes arguments Crashpad can reconstruct`);
        continue;
      }
      if (made.length > MAX_VARIANTS) {
        note(`its arguments come from ${p.fnName}()'s parameters; its callers give more than ${MAX_VARIANTS} variants`);
        continue;
      }
      // Replace the unspecialized entry with one call per caller (and per runtime choice).
      if (p.outcome.kind === "unsupported") this.unsupported.splice(this.unsupported.indexOf(p.outcome.entry), 1);
      else for (const e of p.outcome.entries) this.prismaCalls.splice(this.prismaCalls.indexOf(e), 1);
      made.forEach((e, i) => this.prismaCalls.push({ ...e, variant: { index: i + 1, of: made.length, choices: e.variant?.choices ?? "" } }));
    }
    this.pendingSpecial = [];
  }

  /** Every combination of the runtime choices in a call's arguments, or null when forking doesn't help. */
  private variantsOf(evalArgs: (choices: boolean[]) => { args: Record<string, unknown>; runtime: string[] }): { args: Record<string, unknown>; runtime: string[]; choices: string }[] | "too-many" | null {
    const out: { args: Record<string, unknown>; runtime: string[]; choices: string }[] = [];
    const seen = new Set<string>();
    // Depth-first over decisions in the order choice points are met; a choice point met with
    // its default (first branch) also gets the run with its second branch.
    const stack: boolean[][] = [[]];
    let runs = 0;
    while (stack.length) {
      const prefix = stack.pop()!;
      if (++runs > MAX_VARIANTS * 4) return "too-many";
      this.it.forks = [];
      let r: { args: Record<string, unknown>; runtime: string[] };
      try {
        r = evalArgs(prefix);
      } catch (e) {
        if (!(e instanceof Unsupported)) throw e;
        return null; // something other than a choice can't be reconstructed
      }
      const forks = this.it.forks;
      if (!forks.length) return null; // no choice was involved
      for (let i = forks.length - 1; i >= prefix.length; i--) stack.push([...forks.slice(0, i).map((f) => f.first), false]);
      const key = canonicalJson(r.args);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ ...r, choices: forks.map((f) => `${f.label} → ${f.first ? "first branch" : "second branch"}`).join("; ") });
      if (out.length > MAX_VARIANTS) return "too-many";
    }
    return out;
  }

  /**
   * `client.$use(middleware)`. Middleware can rewrite any model call, so when it's applied
   * no model call is run. A `$use` inside a helper that nothing calls isn't applied.
   */
  private middlewareSite(n: AstNode, info: ModuleInfo, scope: LocalScope, ancestors: AstNode[]): void {
    const where = `${info.m.path}:${n.loc?.start.line ?? 1}`;
    const recv = this.chainClient(n.callee.object, info, scope);
    if (recv?.client.kind === "prisma") {
      this.prismaMiddleware.push({ where, applied: true });
      return;
    }
    if (recv) return;
    const fn = [...ancestors].reverse().find(isFunction);
    const name = fn?.id?.name ?? (() => {
      const i = ancestors.indexOf(fn!);
      const d = i > 0 ? ancestors[i - 1] : null;
      return d?.type === "VariableDeclarator" && d.id.type === "Identifier" ? (d.id.name as string) : null;
    })();
    this.prismaMiddleware.push({ where, applied: true, helper: name ?? null });
  }

  /** Called after every module is extracted: decide whether Prisma middleware applies. */
  finishPrisma(): void {
    for (const inj of this.injections.values()) {
      const owners = [...inj.owners].sort();
      this.clientsSeen.add(`Prisma Client ${inj.name} (${inj.at}, extends PrismaClient) injected into ${owners.length} class(es) (${owners.slice(0, 3).join(", ")}${owners.length > 3 ? ", …" : ""}); Crashpad assumes the injector constructs ${inj.name} itself${inj.notes.length ? `; ${inj.notes.join("; ")}` : ""}`);
    }
    const applied = this.prismaMiddleware.filter((u) => {
      if (!u.helper) return true;
      // Applied if the helper is referenced anywhere other than its own declaration.
      const re = new RegExp(`\\b${u.helper.replace(/[$]/g, "\\$")}\\b`, "g");
      let refs = 0;
      for (const info of this.mods.values()) refs += (info.m.text.match(re) ?? []).length;
      if (refs <= 1) {
        this.clientsSeen.add(`Prisma middleware ($use) in ${u.helper}() at ${u.where} is never called, so it isn't applied`);
        return false;
      }
      return true;
    });
    if (!applied.length) return;
    const reason = `Prisma middleware ($use at ${applied.map((u) => u.where).join(", ")}) can change any model call at runtime, so model calls aren't run`;
    for (const c of this.prismaCalls) this.unsupported.push({ via: "prisma-model", origin: c.origin, construct: c.construct, category: c.category, reason });
    this.prismaCalls = [];
  }

  /** Tagged template whose interpolations are bound parameters (postgres.js, Prisma $queryRaw). */
  private template(n: AstNode, m: ParsedModule, interp: Scope, via: QueryVia): void {
    const q = n.quasi;
    let sql = "";
    const params: ParamSlot[] = [];
    for (let i = 0; i < q.quasis.length; i++) {
      sql += q.quasis[i].value.cooked ?? "";
      if (i < q.expressions.length) {
        const e = q.expressions[i];
        const fragment = e.type === "TaggedTemplateExpression" || (e.type === "CallExpression" && (this.chainClient(e.callee, this.mods.get(m.path)!, new LocalScope(null))?.client.kind === via.replace("-raw", "") || /^(Prisma\.)?(sql|join|raw|empty)$/.test(text(m, e.callee)) || text(m, e.callee).startsWith("Prisma.") || text(m, e.callee).startsWith("sql")));
        if (fragment) {
          this.unsupported.push({ via, origin: loc(m, n), construct: text(m, n), reason: `interpolates a SQL fragment or helper (${text(m, e)}), which is composed at runtime` });
          return;
        }
        params.push(this.slot(e, m, interp));
        sql += `$${params.length}`;
      }
    }
    this.addSql(n, m, via, sql, params);
  }

  private slot(e: AstNode, m: ParsedModule, interp: Scope): ParamSlot {
    try {
      const v = this.it.eval(e, m, interp);
      if (v === null || typeof v === "string" || typeof v === "number" || typeof v === "boolean") return { kind: "literal", value: v };
    } catch {
      /* runtime */
    }
    return { kind: "runtime", expr: text(m, e) };
  }

  private compileWith(n: AstNode, m: ParsedModule, via: QueryVia, fn: () => { sql: string; parameters: readonly unknown[] }, unsupportedVia?: DiscoveryVia): void {
    const start = this.placeholders.length;
    let out: { sql: string; parameters: readonly unknown[] };
    try {
      out = fn();
    } catch (err) {
      const reason = err instanceof Unsupported ? err.message : `Crashpad couldn't compile this chain: ${(err as Error).message}`;
      this.unsupported.push({ via: unsupportedVia ?? via, origin: loc(m, n), construct: text(m, n), reason });
      return;
    }
    const tokens = this.placeholders.slice(start);
    for (const p of tokens) {
      if (out.sql.includes(p.token)) {
        this.unsupported.push({ via, origin: loc(m, n), construct: text(m, n), reason: `a table or column name is only known at runtime (${p.expr})` });
        return;
      }
    }
    const params: ParamSlot[] = out.parameters.map((v) => {
      if (v instanceof Placeholder) return { kind: "runtime", expr: v.expr };
      const tok = tokens.find((p) => typeof v === "string" && v.includes(p.token));
      if (tok) return { kind: "runtime", expr: tok.expr };
      if (v === null || typeof v === "string" || typeof v === "number" || typeof v === "boolean") return { kind: "literal", value: v };
      if (v instanceof Date) return { kind: "literal", value: v.toISOString() };
      if (typeof v === "bigint") return { kind: "literal", value: v.toString() };
      return { kind: "literal", value: JSON.stringify(v) };
    });
    const lib = via.startsWith("kysely") ? "kysely" : via.startsWith("drizzle") ? "drizzle-orm" : null;
    this.addSql(n, m, via, out.sql, params, lib ? `${lib} ${this.libVersions[lib]}` : undefined);
  }

  private addSql(n: AstNode, m: ParsedModule, via: QueryVia, sql: string, params: ParamSlot[] | null, compiledWith?: string, valuesExpr?: string | null): void {
    const origin = loc(m, n);
    let stmts;
    try {
      stmts = parseStatements(sql);
    } catch (err) {
      this.unsupported.push({ via, origin, construct: text(m, n), reason: `the SQL doesn't parse as PostgreSQL: ${(err as SqlParseError).message}` });
      return;
    }
    if (stmts.length !== 1) {
      this.unsupported.push({ via, origin, construct: text(m, n), reason: `the text holds ${stmts.length} statements; Crashpad tests single statements` });
      return;
    }
    const st = stmts[0]!;
    const category = categorize(st.kind, st.node);
    // Session and transaction control (BEGIN, SET, LISTEN…) aren't application queries.
    if (!category && IGNORED_KINDS.has(st.kind)) return;
    if (!category) {
      this.unsupported.push({ via, origin, construct: text(m, n), reason: `${st.kind} statements aren't tested (only SELECT, INSERT, UPDATE, DELETE and MERGE)` });
      return;
    }
    const needed = maxParamNumber(st.node);
    let slots: ParamSlot[];
    if (params === null) slots = Array.from({ length: needed }, (_, i) => ({ kind: "runtime" as const, expr: `${valuesExpr ?? "values"}[${i}]` }));
    else {
      slots = params.slice(0, needed);
      for (let i = slots.length; i < needed; i++) slots.push({ kind: "runtime", expr: `(parameter $${i + 1} not supplied in the source)` });
    }
    this.queries.push({ id: `${via}:${origin.path}:${origin.line}:${origin.column}`, via, origin, sql: sql.trim(), params: slots, category, ...(compiledWith ? { compiledWith } : {}) });
  }

  /** `.query("SELECT …")` on something that isn't a recognized client: reported, not tested. */
  private unrecognized(n: AstNode, m: ParsedModule): void {
    if (n.type !== "CallExpression" || n.callee.type !== "MemberExpression") return;
    const prop = n.callee.property.name;
    if (!["query", "execute", "raw", "unsafe", "none", "one", "many", "any", "oneOrNone", "manyOrNone"].includes(prop)) return;
    const a = n.arguments[0];
    const lit = a?.type === "StringLiteral" ? a.value : a?.type === "TemplateLiteral" && a.expressions.length === 0 ? a.quasis[0].value.cooked : null;
    if (!lit || !/^\s*(with|select|insert|update|delete|merge)\b/i.test(lit)) return;
    try {
      const st = parseStatements(lit);
      if (st.length !== 1 || !categorize(st[0]!.kind, st[0]!.node)) return;
    } catch {
      return;
    }
    this.unsupported.push({ via: "unrecognized-client", origin: loc(m, n), construct: text(m, n), reason: `SQL passed to ${text(m, n.callee)}, whose receiver isn't recognized as a database client Crashpad supports (for example a class field, a dependency-injected client, or another library)` });
  }
}

// ------------------------------------------------------------ helpers

/** Version of an installed dependency, read from its package.json (some packages don't export it). */
function packageVersion(name: string): string {
  let dir = path.dirname(require.resolve(name));
  for (let i = 0; i < 8; i++) {
    const f = path.join(dir, "package.json");
    if (fs.existsSync(f)) {
      const j = JSON.parse(fs.readFileSync(f, "utf8"));
      if (j.name === name) return j.version;
    }
    dir = path.dirname(dir);
  }
  return "unknown";
}

class LocalScope {
  parent: LocalScope | null;
  vars = new Map<string, { init: AstNode | null; scope: LocalScope; client?: ClientKind }>();
  constructor(parent: LocalScope | null) {
    this.parent = parent;
  }
  declare(name: string, b: { init: AstNode | null; scope: LocalScope; client?: ClientKind }): void {
    this.vars.set(name, b);
  }
  lookup(name: string): { init: AstNode | null; scope: LocalScope; client?: ClientKind } | null {
    for (let s: LocalScope | null = this; s; s = s.parent) {
      const b = s.vars.get(name);
      if (b) return b;
    }
    return null;
  }
}

/** Whether a member/call chain passes through `.name`. */
function chainHas(e: AstNode, name: string): boolean {
  for (let cur = e; cur; ) {
    if ((cur.type === "MemberExpression" || cur.type === "OptionalMemberExpression") && !cur.computed && cur.property.name === name) return true;
    if (cur.type === "CallExpression" || cur.type === "OptionalCallExpression") cur = cur.callee;
    else if (cur.type === "MemberExpression" || cur.type === "OptionalMemberExpression") cur = cur.object;
    else if (cur.type === "TSNonNullExpression" || cur.type === "AwaitExpression") cur = cur.expression ?? cur.argument;
    else return false;
  }
  return false;
}

function isFunction(n: AstNode): boolean {
  return ["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression", "ObjectMethod", "ClassMethod", "ClassPrivateMethod"].includes(n.type);
}

function bindParam(s: LocalScope, is: Scope, p: AstNode): void {
  const names: string[] = [];
  const collect = (x: AstNode) => {
    if (!x) return;
    if (x.type === "Identifier") names.push(x.name);
    else if (x.type === "AssignmentPattern") collect(x.left);
    else if (x.type === "ObjectPattern") for (const q of x.properties) collect(q.type === "RestElement" ? q.argument : q.value);
    else if (x.type === "ArrayPattern") for (const q of x.elements) collect(q);
    else if (x.type === "RestElement") collect(x.argument);
    else if (x.type === "TSParameterProperty") collect(x.parameter);
  };
  collect(p);
  for (const n of names) {
    s.declare(n, { init: null, scope: s });
    is.vars.set(n, { kind: "runtime", name: n });
  }
}

/** Register a block's declarations before its statements are visited. */
function hoist(body: AstNode[], s: LocalScope, is: Scope, m: ParsedModule): void {
  const reassigned = new Set<string>();
  const changed = new Set<string>(); // objects/arrays mutated in place: their initial value isn't their runtime value
  for (const st of body) {
    walkAll(st, (n) => {
      if (n.type === "AssignmentExpression" && n.left.type === "Identifier") reassigned.add(n.left.name);
      if (n.type === "UpdateExpression" && n.argument.type === "Identifier") reassigned.add(n.argument.name);
      const mutated = mutatedName(n);
      if (mutated) changed.add(mutated);
    });
  }
  for (const st of body) {
    const decl = st.type === "ExportNamedDeclaration" ? st.declaration : st;
    if (decl?.type !== "VariableDeclaration") continue;
    for (const d of decl.declarations) {
      if (d.id.type === "Identifier") {
        const mutable = decl.kind !== "const" && reassigned.has(d.id.name);
        s.declare(d.id.name, { init: mutable ? null : d.init ?? null, scope: s });
        if (mutable || changed.has(d.id.name) || !d.init) is.vars.set(d.id.name, { kind: "runtime", name: d.id.name });
        else is.vars.set(d.id.name, { kind: "const", init: d.init, scope: is, module: m });
      } else {
        const names: string[] = [];
        walkAll(d.id, (x) => {
          if (x.type === "Identifier") names.push(x.name);
        });
        for (const n of names) {
          s.declare(n, { init: null, scope: s });
          is.vars.set(n, { kind: "runtime", name: n });
        }
      }
    }
  }
}

export function walkAll(n: AstNode, fn: (n: AstNode) => void): void {
  if (!n || typeof n !== "object") return;
  if (typeof n.type === "string") fn(n);
  for (const key of Object.keys(n)) {
    if (key === "loc" || key === "leadingComments" || key === "trailingComments" || key === "extra") continue;
    const v = n[key];
    if (Array.isArray(v)) for (const c of v) walkAll(c, fn);
    else if (v && typeof v === "object" && typeof v.type === "string") walkAll(v, fn);
  }
}

function loc(m: ParsedModule, n: AstNode) {
  return { path: m.path, line: n.loc?.start.line ?? 1, column: (n.loc?.start.column ?? 0) + 1 };
}

function describe(c: ClientKind): string {
  switch (c.kind) {
    case "pg": return "node-postgres client";
    case "pg-wrapper": return `node-postgres query wrapper ${c.via}()`;
    case "postgres-js": return "postgres.js client";
    case "prisma": return "Prisma Client";
    case "drizzle": return "Drizzle database";
    case "kysely": return "Kysely instance";
  }
}

const IGNORED_KINDS = new Set(["TransactionStmt", "VariableSetStmt", "VariableShowStmt", "ListenStmt", "UnlistenStmt", "NotifyStmt", "DiscardStmt", "LockStmt", "CheckPointStmt"]);
const WRITE_KINDS = new Set(["InsertStmt", "UpdateStmt", "DeleteStmt", "MergeStmt"]);

/** read for SELECT (without INTO or data-modifying CTEs), write for DML, null otherwise. */
export function categorize(kind: string, node: Record<string, any>): "read" | "write" | null {
  if (WRITE_KINDS.has(kind)) return "write";
  if (kind !== "SelectStmt" || node.intoClause) return kind === "SelectStmt" ? null : null;
  let modifying = false;
  walk(node, (tag) => {
    if (tag && WRITE_KINDS.has(tag)) modifying = true;
  });
  return modifying ? "write" : "read";
}

export { InterpretedFn, lookup };

// ------------------------------------------------------------ Prisma model calls

function isRuntimeMarker(v: unknown): boolean {
  return !!v && typeof v === "object" && (v as Record<string, unknown>).$crashpad === "runtime";
}

/** Evaluated call arguments → JSON with markers for runtime values. Functions and library values are refused. */
function encodePrismaArgs(v: unknown, runtime: string[], path: string): unknown {
  if (v instanceof Runtime) {
    runtime.push(v.expr);
    return { $crashpad: "runtime", n: runtime.length - 1, expr: v.expr };
  }
  if (v === null || typeof v === "string" || typeof v === "boolean") return v;
  if (typeof v === "number") {
    if (!Number.isFinite(v)) throw new Unsupported(`${path || "an argument"} is ${v}`);
    return v;
  }
  if (typeof v === "bigint") return { $crashpad: "bigint", v: v.toString() };
  if (v === undefined) return undefined;
  if (v instanceof InterpretedFn || typeof v === "function") throw new Unsupported(`${path || "an argument"} is a function`);
  if (isMarkedLib(v)) throw new Unsupported(`${path || "an argument"} is a query-builder value, not plain data`);
  if (Array.isArray(v)) return v.map((x, i) => encodePrismaArgs(x, runtime, `${path}[${i}]`) ?? null);
  if (typeof v === "object" && Object.getPrototypeOf(v) === Object.prototype) {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) {
      const e = encodePrismaArgs(x, runtime, path ? `${path}.${k}` : k);
      if (e !== undefined) out[k] = e;
    }
    return out;
  }
  throw new Unsupported(`${path || "an argument"} isn't plain data`);
}

/** Key-sorted JSON; runtime markers compare by their source text, not their number. */
function canonicalJson(v: unknown): string {
  if (isRuntimeMarker(v)) return JSON.stringify({ runtime: (v as { expr: string }).expr });
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  if (v && typeof v === "object") return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson((v as Record<string, unknown>)[k])}`).join(",")}}`;
  return JSON.stringify(v);
}

/**
 * Why `client.$extends(arg)` changes what model calls do, or null when it doesn't.
 * `query` components rewrite calls and `result` components change results; an extension
 * Crashpad can't read (a variable, a package's factory) is assumed to do either.
 */
/** Which calls a Prisma Client extension changes: query scopes (model or "*", operations or "*") and result models. */
export interface ExtScope {
  at: string;
  query: { model: string; ops: string[] | "*" }[];
  result: string[];
}

function covers(q: ExtScope["query"][number], model: string, action: string): boolean {
  return (q.model === "*" || q.model === model) && (q.ops === "*" || q.ops.includes(action));
}

/**
 * Read an extension's components. query/result components change the calls they name;
 * model/client components only add methods, so existing calls are unaffected. Returns
 * { unreadable } when the extension can't be read, which blocks every call on the client.
 */
function prismaExtensionScope(arg: AstNode | undefined, m: ParsedModule, r: OptionResolver | null): ExtScope | { unreadable: string } {
  const at = arg ? `${m.path}:${arg.loc?.start.line ?? 1}` : m.path;
  const unreadable = (why: string) => ({ unreadable: `${why} (${at}); Crashpad can't see which model calls it changes, so they aren't run` });
  let d = deref(arg, m, r);
  // Prisma.defineExtension({...}) is the same object.
  if (d?.node.type === "CallExpression" && /(^|\.)defineExtension$/.test(text(d.m, d.node.callee)) && d.node.arguments[0]) d = deref(d.node.arguments[0], d.m, r);
  if (d?.node.type !== "ObjectExpression") return unreadable(`the client is extended with ${arg ? text(m, arg).slice(0, 60) : "an extension"}`);
  const out: ExtScope = { at: `${d.m.path}:${d.node.loc?.start.line ?? 1}`, query: [], result: [] };
  const keyOf = (p: AstNode) => (p.key?.type === "Identifier" ? p.key.name : p.key?.value) as string | undefined;
  const objOf = (p: AstNode): AstNode | null => {
    const v = deref(p.value, d!.m, r);
    return v?.node.type === "ObjectExpression" ? v.node : null;
  };
  for (const p of d.node.properties as AstNode[]) {
    if (p.type === "SpreadElement") return unreadable("the client is extended with an object Crashpad can't read fully");
    const k = keyOf(p);
    if (k === "query") {
      const q = objOf(p);
      if (!q) return unreadable("the client's query extension isn't an object Crashpad can read");
      for (const mp of q.properties as AstNode[]) {
        if (mp.type === "SpreadElement") return unreadable("the client's query extension includes a spread");
        const mk = keyOf(mp)!;
        if (mk !== "$allModels" && mk.startsWith("$")) {
          // query.$allOperations / $queryRaw…: $allOperations covers every model call.
          if (mk === "$allOperations") out.query.push({ model: "*", ops: "*" });
          continue;
        }
        const ops = mp.type === "ObjectProperty" ? objOf(mp) : null;
        if (!ops) {
          out.query.push({ model: mk === "$allModels" ? "*" : mk, ops: "*" });
          continue;
        }
        const names = (ops.properties as AstNode[]).map((o) => (o.type === "SpreadElement" ? null : keyOf(o)));
        out.query.push({ model: mk === "$allModels" ? "*" : mk, ops: names.some((n) => n === null || n === "$allOperations") ? "*" : (names as string[]) });
      }
    } else if (k === "result") {
      const rr = objOf(p);
      if (!rr) return unreadable("the client's result extension isn't an object Crashpad can read");
      for (const mp of rr.properties as AstNode[]) {
        if (mp.type === "SpreadElement") return unreadable("the client's result extension includes a spread");
        const mk = keyOf(mp)!;
        out.result.push(mk === "$allModels" ? "*" : mk);
      }
    }
  }
  return out;
}

/** Cross-module lookups the option checks need; implemented by the extractor. */
export interface OptionResolver {
  /** What a name in module m holds: a const's initializer, a property destructured from an object or a helper's result, or an import. */
  valueOf(name: string, m: ParsedModule): { node: AstNode; m: ParsedModule } | null;
  /** The object literal a call to a project function returns (one return, or an arrow's body). */
  callResult(call: AstNode, m: ParsedModule): { node: AstNode; m: ParsedModule } | null;
  /** The callee is pg's Pool or a project class that extends it. */
  isPoolClass(callee: AstNode, m: ParsedModule): boolean;
}
type At = { node: AstNode; m: ParsedModule };

function deref(n: AstNode | undefined, m: ParsedModule, r: OptionResolver | null, depth = 0): At | null {
  if (!n || depth > 10) return null;
  if (n.type === "TSAsExpression" || n.type === "TSSatisfiesExpression" || n.type === "TSNonNullExpression" || n.type === "ParenthesizedExpression") return deref(n.expression, m, r, depth + 1);
  if (n.type === "Identifier") {
    const v = r ? r.valueOf(n.name as string, m) : ((x) => (x ? { node: x, m } : null))(findConstInit(m, n.name as string));
    return v ? deref(v.node, v.m, r, depth + 1) ?? v : null;
  }
  if (n.type === "CallExpression" && r) {
    const v = r.callResult(n, m);
    return v ? deref(v.node, v.m, r, depth + 1) ?? v : { node: n, m };
  }
  return { node: n, m };
}

/** A literal value (objects, arrays, strings, numbers, booleans, null), following consts; undefined when not static. */
function literalValue(n: AstNode | undefined, m: ParsedModule, r: OptionResolver | null, depth = 0): unknown {
  const at = deref(n, m, r, depth + 1);
  if (!at || depth > 10) return undefined;
  const x = at.node;
  switch (x.type) {
    case "StringLiteral":
    case "NumericLiteral":
    case "BooleanLiteral":
      return x.value;
    case "NullLiteral":
      return null;
    case "ArrayExpression": {
      const out: unknown[] = [];
      for (const e of x.elements as AstNode[]) {
        const v = literalValue(e, at.m, r, depth + 1);
        if (v === undefined) return undefined;
        out.push(v);
      }
      return out;
    }
    case "ObjectExpression": {
      const out: Record<string, unknown> = {};
      for (const p of x.properties as AstNode[]) {
        if (p.type !== "ObjectProperty" || p.computed) return undefined;
        const v = literalValue(p.value, at.m, r, depth + 1);
        if (v === undefined) return undefined;
        out[(p.key.name ?? p.key.value) as string] = v;
      }
      return out;
    }
    default:
      return undefined;
  }
}

/**
 * PrismaClient constructor options that change queries or results (anything beyond connection
 * and logging). Returns why the client's calls can't be run, or null. A static `omit` is
 * recorded in `found`: Crashpad's client applies the same global omit, so results match the
 * application's.
 */
function prismaOptionsEffect(arg: AstNode | undefined, m: ParsedModule, notes: string[] = [], r: OptionResolver | null = null, found: { omit?: unknown } = {}): string | null {
  if (!arg) return null;
  const at = deref(arg, m, r);
  if (at?.node.type !== "ObjectExpression") return `the PrismaClient is created with options Crashpad can't read (${m.path}:${arg.loc?.start.line ?? 1}), so its model calls aren't run`;
  const om = at.m;
  const harmless = new Set(["datasourceUrl", "datasources", "log", "errorFormat", "transactionOptions", "__internal"]);
  for (const p of at.node.properties as AstNode[]) {
    if (p.type === "SpreadElement") {
      // ...(flag ? LOG_OPTIONS : {}) or ...createOptions(): fine when every value it can take is an object literal Crashpad can check.
      const objs = spreadObjects(p.argument, om, r);
      if (!objs) return `the PrismaClient's options include a spread Crashpad can't read (${om.path}:${p.loc?.start.line ?? 1}), so its model calls aren't run`;
      for (const o of objs) {
        const why = prismaOptionsEffect(o.node, o.m, notes, r, found);
        if (why) return why;
      }
      continue;
    }
    const k = p.key?.type === "Identifier" ? p.key.name : p.key?.value;
    if (k === "adapter") {
      const why = prismaAdapterEffect(p.shorthand ? p.key : p.value, om, notes, r);
      if (why) return `the PrismaClient's driver adapter (${om.path}:${p.loc?.start.line ?? 1}) ${why}, so its model calls aren't run`;
      continue;
    }
    if (k === "omit") {
      const v = literalValue(p.shorthand ? p.key : p.value, om, r);
      if (!v || typeof v !== "object") return `the PrismaClient's global omit (${om.path}:${p.loc?.start.line ?? 1}) isn't a value Crashpad can read, so its model calls aren't run`;
      found.omit = v;
      notes.push(`its global omit (${JSON.stringify(v).slice(0, 120)}) is applied to Crashpad's client too`);
      continue;
    }
    if (typeof k === "string" && !harmless.has(k)) return `the PrismaClient is created with the option ${k} (${om.path}:${at.node.loc?.start.line ?? 1}), which can change queries or results, so its model calls aren't run`;
  }
  return null;
}

/**
 * A driver adapter only executes the SQL Prisma's query compiler writes, so it doesn't change
 * queries, with exceptions: an adapter option that sets the schema (search path) changes which
 * tables the SQL names, and adapters for other databases or unknown wrappers can do anything.
 * Returns why the adapter can't be relied on, or null for a plain PostgreSQL adapter.
 */
const PG_ADAPTERS = new Set(["PrismaPg", "PrismaNeon"]);
// Connection and pool settings, and callbacks that only observe connection errors.
const ADAPTER_OPTIONS_OK = new Set(["connectionString", "max", "min", "idleTimeoutMillis", "connectionTimeoutMillis", "ssl", "statement_timeout", "query_timeout", "application_name", "keepAlive", "allowExitOnIdle", "maxUses", "maxLifetimeSeconds", "host", "port", "user", "password", "database", "disposeExternalPool", "onPoolError", "onConnectionError", "idle_in_transaction_session_timeout"]);
function prismaAdapterEffect(v: AstNode | undefined, m: ParsedModule, notes: string[] = [], r: OptionResolver | null = null): string | null {
  const at = deref(v, m, r);
  const node = at?.node;
  if (node?.type !== "NewExpression" || node.callee?.type !== "Identifier") return "can't be identified as a PostgreSQL adapter (Crashpad recognizes new PrismaPg(…) and new PrismaNeon(…))";
  const am = at!.m;
  const name = node.callee.name as string;
  if (!PG_ADAPTERS.has(name)) return `is ${name}, which Crashpad doesn't recognize as a PostgreSQL adapter`;
  const checkOptions = (obj: At): string | null => {
    for (const p of obj.node.properties as AstNode[]) {
      if (p.type === "SpreadElement") {
        const objs = spreadObjects(p.argument, obj.m, r);
        if (!objs) return "has options Crashpad can't read (a spread)";
        for (const o of objs) {
          const why = checkOptions(o);
          if (why) return why;
        }
        continue;
      }
      const k = p.key?.type === "Identifier" ? p.key.name : p.key?.value;
      if (k === "schema") {
        const val = p.shorthand ? p.key : p.value;
        if (val.type === "StringLiteral" && val.value === "public") continue;
        if (val.type === "StringLiteral" || val.type === "TemplateLiteral") return `sets the database schema to ${text(obj.m, val).slice(0, 40)} (${name} option schema), which changes the tables the SQL names`;
        // Configured at runtime (for example ?schema= in DATABASE_URL): a deployment setting like the URL itself.
        notes.push(`its adapter's schema comes from runtime configuration (${text(obj.m, val).slice(0, 40)}); like the database URL, that's a deployment setting, and Crashpad runs against its own test database, where the migrations created the tables in the default schema`);
        continue;
      }
      if (typeof k !== "string" || !ADAPTER_OPTIONS_OK.has(k)) return `has the option ${String(k)}, which Crashpad can't rule out changing queries`;
    }
    return null;
  };
  for (const [i, a] of ((node.arguments ?? []) as AstNode[]).entries()) {
    if (a.type === "StringLiteral" || a.type === "TemplateLiteral" || a.type === "MemberExpression") continue; // a connection string
    const d = deref(a, am, r);
    if (!d) return `has options Crashpad can't read (${text(am, a).slice(0, 40)})`;
    // A pg Pool (or a subclass of it) as the connection.
    if (i === 0 && d.node.type === "NewExpression" && (r ? r.isPoolClass(d.node.callee, d.m) : (d.node.callee.type === "Identifier" && d.node.callee.name === "Pool") || (d.node.callee.type === "MemberExpression" && d.node.callee.property.name === "Pool"))) continue;
    if (d.node.type !== "ObjectExpression") return `has options Crashpad can't read (${text(am, a).slice(0, 40)})`;
    const why = checkOptions(d);
    if (why) return why;
  }
  return null;
}

/** The object literals a spread argument can evaluate to, or null when that isn't known statically. */
function spreadObjects(n: AstNode, m: ParsedModule, r: OptionResolver | null = null, depth = 0): At[] | null {
  if (depth > 8) return null;
  if (n.type === "ConditionalExpression") {
    const a = spreadObjects(n.consequent, m, r, depth + 1);
    const b = spreadObjects(n.alternate, m, r, depth + 1);
    return a && b ? [...a, ...b] : null;
  }
  if (n.type === "LogicalExpression" && n.operator === "&&") return spreadObjects(n.right, m, r, depth + 1); // a falsy left spreads nothing
  if (n.type === "TSAsExpression" || n.type === "TSSatisfiesExpression" || n.type === "ParenthesizedExpression") return spreadObjects(n.expression, m, r, depth + 1);
  const at = deref(n, m, r);
  if (!at) return null;
  if (at.node.type === "ObjectExpression") return [at];
  if (at.node !== n && (at.node.type === "ConditionalExpression" || at.node.type === "LogicalExpression")) return spreadObjects(at.node, at.m, r, depth + 1);
  return null;
}

/** A function's own return values (not those of functions nested in it). */
function ownReturns(fn: AstNode): AstNode[] {
  const out: AstNode[] = [];
  const visit = (n: AstNode | null | undefined): void => {
    if (!n || typeof n !== "object") return;
    if (n !== fn && (n.type === "FunctionDeclaration" || n.type === "FunctionExpression" || n.type === "ArrowFunctionExpression" || n.type === "ObjectMethod" || n.type === "ClassMethod")) return;
    if (n.type === "ReturnStatement" && n.argument) out.push(n.argument);
    for (const k of Object.keys(n)) {
      if (k === "loc" || k === "start" || k === "end" || k === "leadingComments" || k === "trailingComments") continue;
      const c = (n as Record<string, unknown>)[k];
      if (Array.isArray(c)) for (const x of c) visit(x as AstNode);
      else if (c && typeof c === "object" && typeof (c as AstNode).type === "string") visit(c as AstNode);
    }
  };
  visit(fn.body);
  return out;
}

function enclosingClass(ast: AstNode | null, pos: number): AstNode | null {
  let best: AstNode | null = null;
  const visit = (n: AstNode | null | undefined): void => {
    if (!n || typeof n !== "object" || typeof n.start !== "number" || n.start > pos || (n.end ?? 0) < pos) return;
    if (n.type === "ClassDeclaration" || n.type === "ClassExpression") best = n;
    for (const k of Object.keys(n)) {
      if (k === "loc" || k === "leadingComments" || k === "trailingComments") continue;
      const c = (n as Record<string, unknown>)[k];
      if (Array.isArray(c)) for (const x of c) visit(x as AstNode);
      else if (c && typeof c === "object" && typeof (c as AstNode).type === "string") visit(c as AstNode);
    }
  };
  visit(ast?.program ?? ast);
  return best;
}

function findConstInit(m: ParsedModule, name: string): AstNode | undefined {
  let found: AstNode | undefined;
  const visit = (n: AstNode | null | undefined): void => {
    if (!n || typeof n !== "object" || found) return;
    if (n.type === "VariableDeclarator" && n.id?.type === "Identifier" && n.id.name === name && n.init) {
      found = n.init;
      return;
    }
    for (const k of Object.keys(n)) {
      if (k === "loc" || k === "start" || k === "end") continue;
      const c = (n as Record<string, unknown>)[k];
      if (Array.isArray(c)) for (const x of c) visit(x as AstNode);
      else if (c && typeof c === "object" && typeof (c as AstNode).type === "string") visit(c as AstNode);
    }
  };
  visit(m.ast);
  return found;
}

/** At most this many argument variants are run for one call site. */
export const MAX_VARIANTS = 8;
/** At most this many direct callers are followed to specialize helper-built arguments. */
export const MAX_CALLERS = 5;

function paramNames(fn: AstNode): string[] {
  const out: string[] = [];
  const collect = (x: AstNode | null | undefined): void => {
    if (!x) return;
    if (x.type === "Identifier") out.push(x.name);
    else if (x.type === "AssignmentPattern") collect(x.left);
    else if (x.type === "ObjectPattern") for (const q of x.properties) collect(q.type === "RestElement" ? q.argument : q.value);
    else if (x.type === "ArrayPattern") for (const q of x.elements) collect(q);
    else if (x.type === "RestElement") collect(x.argument);
  };
  for (const p of fn.params as AstNode[]) collect(p);
  return out;
}

/** A whole object argument position (where, data, …) is a runtime value taken from one of these parameters. */
/** A whole object argument position (where, data, …) is a runtime value: from one of `params`, or any (null). */
function objectFromParam(args: Record<string, unknown>, params: string[] | null): boolean {
  for (const k of ["where", "data", "select", "include", "orderBy", "create", "update", "cursor"]) {
    const v = args[k];
    if (isRuntimeMarker(v)) {
      if (!params) return true;
      const root = /^[A-Za-z_$][\w$]*/.exec((v as { expr: string }).expr)?.[0];
      if (root && params.includes(root)) return true;
    }
  }
  return false;
}

/** Bind a function's parameters to a call's argument values (defaults evaluated with `evalDefault`). */
function bindArgs(fn: AstNode, values: unknown[], scope: Scope, evalDefault: (n: AstNode) => unknown): void {
  const set = (name: string, v: unknown) => scope.vars.set(name, { kind: "value", value: v });
  const bind = (p: AstNode, v: unknown): void => {
    if (p.type === "Identifier") set(p.name, v);
    else if (p.type === "AssignmentPattern") bind(p.left, v === undefined ? evalDefault(p.right) : v);
    else if (p.type === "ObjectPattern" && v && typeof v === "object" && !(v instanceof Runtime)) {
      for (const q of p.properties as AstNode[]) {
        if (q.type === "RestElement") {
          for (const n of paramNames({ params: [q] } as unknown as AstNode)) scope.vars.set(n, { kind: "runtime", name: n });
          continue;
        }
        const key = q.computed ? null : ((q.key.name ?? q.key.value) as string);
        bind(q.value, key === null ? new Runtime("computed") : (v as Record<string, unknown>)[key]);
      }
    } else for (const n of paramNames({ params: [p] } as unknown as AstNode)) scope.vars.set(n, { kind: "runtime", name: n });
  };
  (fn.params as AstNode[]).forEach((p, i) => bind(p, values[i]));
}

const MUTATING_METHODS = new Set(["push", "pop", "shift", "unshift", "splice", "sort", "reverse", "fill", "copyWithin"]);

/** The variable whose object or array this node changes in place: x.a = …, x[k]++, delete x.a, x.push(…), Object.assign(x, …). */
function mutatedName(n: AstNode): string | null {
  const root = (e: AstNode | null | undefined): string | null => {
    let cur = e;
    while (cur && (cur.type === "MemberExpression" || cur.type === "OptionalMemberExpression" || cur.type === "TSNonNullExpression")) cur = cur.type === "TSNonNullExpression" ? cur.expression : cur.object;
    return cur?.type === "Identifier" ? (cur.name as string) : null;
  };
  if (n.type === "AssignmentExpression" && (n.left.type === "MemberExpression" || n.left.type === "OptionalMemberExpression")) return root(n.left);
  if (n.type === "UpdateExpression" && n.argument.type === "MemberExpression") return root(n.argument);
  if (n.type === "UnaryExpression" && n.operator === "delete") return root(n.argument);
  if ((n.type === "CallExpression" || n.type === "OptionalCallExpression") && (n.callee.type === "MemberExpression" || n.callee.type === "OptionalMemberExpression")) {
    const c = n.callee;
    if (!c.computed && MUTATING_METHODS.has(c.property.name) && c.object.type === "Identifier") return c.object.name as string;
    if (!c.computed && c.object.type === "Identifier" && c.object.name === "Object" && (c.property.name === "assign" || c.property.name === "defineProperty")) return root(n.arguments[0]);
  }
  return null;
}
