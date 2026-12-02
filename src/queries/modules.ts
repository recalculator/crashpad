import { parse } from "@babel/parser";
import type { Source } from "../source.ts";
import type { DiscoveryLimits, ExcludedEntry } from "./types.ts";

/**
 * The project's JavaScript/TypeScript modules: which files are scanned (with explicit
 * exclusions and limits), their syntax trees, and how an import specifier resolves to a
 * file. Files are only parsed, never loaded.
 */

export type AstNode = { type: string; loc?: { start: { line: number; column: number } }; start?: number; end?: number; [k: string]: any };

export const CODE_EXT = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];

/** Directories never scanned, with the reason shown in the coverage report. */
const SKIP_DIRS: Record<string, string> = {
  node_modules: "installed dependencies",
  ".git": "version control data",
  dist: "build output",
  build: "build output",
  out: "build output",
  ".next": "build output",
  ".nuxt": "build output",
  ".turbo": "build cache",
  ".vercel": "deployment output",
  coverage: "test coverage output",
  vendor: "vendored code",
  __tests__: "tests",
  __mocks__: "test mocks",
  test: "tests",
  tests: "tests",
  e2e: "tests",
  cypress: "tests",
  playwright: "tests",
  fixtures: "test fixtures",
  examples: "examples",
  example: "examples",
  docs: "documentation",
  storybook: "storybook",
  ".storybook": "storybook",
  migrations: "migrations (applied as migrations, not application queries)",
  "prisma/migrations": "migrations (applied as migrations, not application queries)",
};

const TEST_FILE = /\.(test|spec|e2e|stories)\.[cm]?[jt]sx?$/;

export interface ScannedFile {
  path: string;
  text: string;
  kind: "code" | "sql";
}

export interface ScanResult {
  files: ScannedFile[];
  excluded: ExcludedEntry[];
  stoppedEarly: string | null;
}

/** Walk the project, collecting code and SQL files within the limits. */
export async function scanFiles(source: Source, root: string, limits: DiscoveryLimits): Promise<ScanResult> {
  const files: ScannedFile[] = [];
  const excluded: ExcludedEntry[] = [];
  let bytes = 0;
  let stoppedEarly: string | null = null;
  const join = (d: string, n: string) => (d === "." ? n : `${d}/${n}`);
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (stoppedEarly) return;
    if (depth > limits.maxDepth) {
      excluded.push({ path: `${dir}/`, reason: `deeper than ${limits.maxDepth} directory levels` });
      return;
    }
    const names = (await source.listFiles(dir)) ?? [];
    for (const n of names) {
      const p = join(dir, n);
      const ext = n.slice(n.lastIndexOf("."));
      const isSql = ext === ".sql";
      if (!isSql && !CODE_EXT.includes(ext)) continue;
      if (n.endsWith(".d.ts") || n.endsWith(".min.js")) continue;
      if (TEST_FILE.test(n)) {
        excluded.push({ path: p, reason: "test file" });
        continue;
      }
      if (files.length >= limits.maxFiles) {
        stoppedEarly = `the limit of ${limits.maxFiles} files was reached`;
        return;
      }
      const text = await source.readFile(p);
      if (text === null) continue;
      if (text.length > limits.maxFileBytes) {
        excluded.push({ path: p, reason: `larger than ${Math.round(limits.maxFileBytes / 1024)} KiB` });
        continue;
      }
      if (bytes + text.length > limits.maxTotalBytes) {
        stoppedEarly = `the limit of ${Math.round(limits.maxTotalBytes / 1024 / 1024)} MiB of source was reached`;
        return;
      }
      bytes += text.length;
      files.push({ path: p, text, kind: isSql ? "sql" : "code" });
    }
    for (const d of (await source.listDirs(dir)) ?? []) {
      const p = join(dir, d);
      const why = SKIP_DIRS[d] ?? SKIP_DIRS[p] ?? (d === "drizzle" && (await source.readFile(`${p}/meta/_journal.json`)) !== null ? "generated migrations (drizzle-kit)" : null) ?? (d.startsWith(".") ? "hidden directory" : null);
      if (why) {
        if (d !== "node_modules" && d !== ".git") excluded.push({ path: `${p}/`, reason: why });
        continue;
      }
      await walk(p, depth + 1);
    }
  };
  await walk(root, 0);
  return { files, excluded, stoppedEarly };
}

export interface ParsedModule {
  path: string;
  text: string;
  ast: AstNode | null;
  parseError?: string;
}

export function parseModule(path: string, text: string): ParsedModule {
  const ts = /\.[cm]?tsx?$/.test(path);
  const plugins: any[] = ts ? ["typescript", "decorators-legacy"] : ["jsx", "decorators-legacy"];
  if (path.endsWith(".tsx")) plugins.push("jsx");
  for (const sourceType of ["module", "script"] as const) {
    try {
      const ast = parse(text, { sourceType, plugins, errorRecovery: true, allowReturnOutsideFunction: true, allowImportExportEverywhere: true }) as unknown as AstNode;
      return { path, text, ast };
    } catch (err) {
      if (sourceType === "script") return { path, text, ast: null, parseError: (err as Error).message };
    }
  }
  return { path, text, ast: null };
}

/** tsconfig/jsconfig `paths` aliases, e.g. "@/*" → ["src/*"]; workspace packages are expressed the same way. */
export interface PathAliases {
  baseDir: string;
  paths: Array<{ prefix: string; wildcard: boolean; targets: string[] }>;
  /** Workspace package mappings don't resolve bare specifiers against baseDir (unlike tsconfig baseUrl). */
  noBaseUrl?: boolean;
}

/**
 * Workspace packages of a monorepo (npm/yarn `workspaces`, pnpm-workspace.yaml), so that
 * `import { prisma } from "@acme/db"` resolves to the package's source like a path alias.
 * Only one-level globs such as `packages/*` are expanded.
 */
/** Workspace package directories (npm/yarn `workspaces`, pnpm-workspace.yaml), relative to root. */
export async function workspaceDirs(source: Source, root: string): Promise<string[]> {
  const join = (d: string, n: string) => (d === "." ? n : `${d}/${n}`);
  const globs: string[] = [];
  const pkg = await source.readFile(join(root, "package.json"));
  if (pkg) {
    try {
      const j = JSON.parse(pkg);
      const ws = Array.isArray(j.workspaces) ? j.workspaces : Array.isArray(j.workspaces?.packages) ? j.workspaces.packages : [];
      globs.push(...ws.filter((x: unknown) => typeof x === "string"));
    } catch {
      /* not a workspace root */
    }
  }
  const pnpm = await source.readFile(join(root, "pnpm-workspace.yaml"));
  if (pnpm) for (const m of pnpm.matchAll(/^\s*-\s*['"]?([^'"\n#]+?)['"]?\s*$/gm)) globs.push(m[1]!.trim());
  const dirs: string[] = [];
  for (const g of globs) {
    if (g.startsWith("!")) continue;
    if (g.endsWith("/*") || g.endsWith("/**")) {
      const parent = g.replace(/\/\*\*?$/, "");
      for (const d of (await source.listDirs(join(root, parent))) ?? []) dirs.push(`${parent}/${d}`);
    } else if (!g.includes("*")) dirs.push(g);
  }
  return dirs;
}

export async function readWorkspaces(source: Source, root: string): Promise<PathAliases[]> {
  const join = (d: string, n: string) => (d === "." ? n : `${d}/${n}`);
  const dirs = await workspaceDirs(source, root);
  const paths: PathAliases["paths"] = [];
  for (const d of dirs) {
    const t = await source.readFile(join(root, `${d}/package.json`));
    if (!t) continue;
    try {
      const j = JSON.parse(t);
      if (typeof j.name !== "string") continue;
      const pick = (e: unknown): string | undefined => (typeof e === "string" ? e : e && typeof e === "object" ? ([(e as any).import, (e as any).default, (e as any).require, (e as any).types].find((x) => typeof x === "string") as string | undefined) : undefined);
      // An entry in build output that isn't committed (dist/index.js) also maps to the source it's
      // built from: the same path without the build folder, and under src/ (dist/src/prisma.js → src/prisma.ts).
      const withSource = (entry: string): string[] => {
        const rel = entry.replace(/^\.\//, "");
        const m = /^(dist|build|lib|out)\/(.*)$/.exec(rel);
        const out = [`${d}/${rel}`];
        if (m) out.push(`${d}/${m[2]}`, `${d}/src/${m[2]!.replace(/^src\//, "")}`);
        return out;
      };
      const dot = typeof j.exports === "string" ? j.exports : j.exports?.["."];
      const entry = [pick(dot), j.main, j.types, j.module].find((x) => typeof x === "string") as string | undefined;
      paths.push({ prefix: j.name, wildcard: false, targets: entry ? withSource(entry) : [d] });
      if (j.exports && typeof j.exports === "object") {
        for (const [k, v] of Object.entries(j.exports as Record<string, unknown>)) {
          if (k === "." || !k.startsWith("./") || k.includes("*")) continue;
          const e = pick(v);
          if (e) paths.push({ prefix: `${j.name}/${k.slice(2)}`, wildcard: false, targets: withSource(e) });
        }
      }
      paths.push({ prefix: `${j.name}/`, wildcard: true, targets: [`${d}/`, `${d}/src/`] });
    } catch {
      /* unreadable package.json: that package's imports stay unresolved */
    }
  }
  return paths.length ? [{ baseDir: root, paths, noBaseUrl: true }] : [];
}

function stripJsonComments(t: string): string {
  return t.replace(/("(?:\\.|[^"\\])*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (m, s) => s ?? "").replace(/,\s*([}\]])/g, "$1");
}

/**
 * Path aliases from tsconfig/jsconfig files: the root's (tsconfig.json, jsconfig.json, and Nx's
 * tsconfig.base.json) and one level under common monorepo folders. `extends` chains with
 * relative paths are followed as TypeScript does: the child's settings override the
 * parent's, `baseUrl` is relative to the config that sets it, and `paths` are relative to
 * `baseUrl` or, without one, to the config that sets them. Package `extends`
 * (@tsconfig/node20 …) aren't followed; they don't normally carry paths.
 */
export async function readAliases(source: Source, root: string): Promise<PathAliases[]> {
  const out: PathAliases[] = [];
  const configs: string[] = [];
  const join = (d: string, n: string) => (d === "." ? n : `${d}/${n}`);
  for (const n of ["tsconfig.json", "jsconfig.json", "tsconfig.base.json"]) configs.push(join(root, n));
  // Workspace packages: one level under common monorepo folders.
  for (const ws of ["apps", "packages", "services", "libs"]) {
    for (const d of (await source.listDirs(join(root, ws))) ?? []) for (const n of ["tsconfig.json", "jsconfig.json"]) configs.push(join(join(root, ws), `${d}/${n}`));
  }
  type Resolved = { baseUrl?: string; baseUrlDir?: string; paths?: Record<string, string[]>; pathsDir?: string };
  const load = async (file: string, seen: Set<string>): Promise<Resolved | null> => {
    if (seen.has(file) || seen.size > 10) return {};
    seen.add(file);
    const t = await source.readFile(file);
    if (t === null) return null;
    let j: { extends?: string | string[]; compilerOptions?: { baseUrl?: string; paths?: Record<string, string[]> } };
    try {
      j = JSON.parse(stripJsonComments(t));
    } catch {
      return null; // an unreadable tsconfig only loses alias resolution
    }
    const dir = file.includes("/") ? file.slice(0, file.lastIndexOf("/")) : ".";
    let merged: Resolved = {};
    for (const ext of typeof j.extends === "string" ? [j.extends] : Array.isArray(j.extends) ? j.extends : []) {
      if (!ext.startsWith(".")) continue;
      const target = normalize(join(dir, ext.endsWith(".json") ? ext : `${ext}.json`));
      const parent = await load(target, seen);
      if (parent) merged = { ...merged, ...Object.fromEntries(Object.entries(parent).filter(([, v]) => v !== undefined)) };
    }
    const co = j.compilerOptions ?? {};
    if (typeof co.baseUrl === "string") merged = { ...merged, baseUrl: co.baseUrl, baseUrlDir: dir };
    if (co.paths && typeof co.paths === "object") merged = { ...merged, paths: co.paths, pathsDir: dir };
    return merged;
  };
  const seenEntries = new Set<string>();
  for (const c of configs) {
    const r = await load(c, new Set());
    if (!r || (!r.paths && r.baseUrl === undefined)) continue;
    const baseDir = r.baseUrl !== undefined ? normalize(join(r.baseUrlDir!, r.baseUrl)) : normalize(r.pathsDir ?? (c.includes("/") ? c.slice(0, c.lastIndexOf("/")) : "."));
    const paths = Object.entries(r.paths ?? {}).map(([k, v]) => ({ prefix: k.replace(/\*$/, ""), wildcard: k.endsWith("*"), targets: v.map((x) => x.replace(/\*$/, "")) }));
    const key = `${baseDir}|${JSON.stringify(paths)}`;
    if (seenEntries.has(key)) continue; // the same settings inherited by several packages
    seenEntries.add(key);
    out.push({ baseDir, paths });
  }
  return out;
}

export function normalize(p: string): string {
  const parts: string[] = [];
  for (const s of p.split("/")) {
    if (s === "" || s === ".") continue;
    if (s === "..") parts.pop();
    else parts.push(s);
  }
  return parts.join("/") || ".";
}

/**
 * Resolve an import specifier from `fromFile` to a scanned file path, or null for a
 * package (or an unresolvable path).
 */
export function resolveImport(spec: string, fromFile: string, files: Set<string>, aliases: PathAliases[]): string | null {
  const candidates: string[] = [];
  const dir = fromFile.includes("/") ? fromFile.slice(0, fromFile.lastIndexOf("/")) : ".";
  if (spec.startsWith(".")) candidates.push(normalize(`${dir}/${spec}`));
  else {
    for (const a of aliases) {
      for (const p of a.paths) {
        if (p.wildcard ? spec.startsWith(p.prefix) : spec === p.prefix) {
          for (const t of p.targets) candidates.push(normalize(`${a.baseDir}/${t}${p.wildcard ? spec.slice(p.prefix.length) : ""}`));
        }
      }
      if (!a.noBaseUrl && (!a.paths.length || !a.paths.some((p) => spec.startsWith(p.prefix)))) candidates.push(normalize(`${a.baseDir}/${spec}`));
    }
  }
  for (const c of candidates) {
    const bare = c.replace(/\.(js|jsx|mjs|cjs)$/, "");
    const tries = [c, ...CODE_EXT.map((e) => bare + e), ...CODE_EXT.map((e) => `${c}/index${e}`)];
    for (const t of tries) if (files.has(t)) return t;
  }
  return null;
}

// ------------------------------------------------------------ library versions

export interface ProjectLibVersion {
  /** The version, or the lowest version a declared range allows. */
  version: string;
  /** Where it was read: a lockfile (resolved) or a package.json range (declared). */
  from: string;
  resolved: boolean;
}

/**
 * The versions of `names` the project uses, read from lockfiles (resolved) and, when no
 * lockfile names them, from package.json ranges (declared). Nothing is installed or run.
 */
export async function projectLibraryVersions(source: Source, root: string, names: string[]): Promise<Record<string, ProjectLibVersion[]>> {
  const join = (d: string, n: string) => (d === "." ? n : `${d}/${n}`);
  const out: Record<string, ProjectLibVersion[]> = Object.fromEntries(names.map((n) => [n, []]));
  const esc = (n: string) => n.replace(/[.*+?^${}()|[\]\\/-]/g, "\\$&");
  const add = (name: string, v: ProjectLibVersion) => {
    if (!out[name]!.some((x) => x.version === v.version && x.resolved === v.resolved)) out[name]!.push(v);
  };
  const lock = await source.readFile(join(root, "package-lock.json"));
  if (lock) {
    try {
      const j = JSON.parse(lock) as { packages?: Record<string, { version?: string }>; dependencies?: Record<string, { version?: string }> };
      for (const [key, v] of Object.entries(j.packages ?? {})) {
        for (const n of names) if ((key === `node_modules/${n}` || key.endsWith(`/node_modules/${n}`)) && v.version) add(n, { version: v.version, from: "package-lock.json", resolved: true });
      }
      for (const n of names) if (j.dependencies?.[n]?.version) add(n, { version: j.dependencies[n]!.version!, from: "package-lock.json", resolved: true });
    } catch {
      /* unreadable lockfile: fall back to declarations */
    }
  }
  const pnpm = await source.readFile(join(root, "pnpm-lock.yaml"));
  if (pnpm) for (const n of names) for (const m of pnpm.matchAll(new RegExp(`^\\s+['"]?/?${esc(n)}[@/](\\d+\\.\\d+\\.\\d+[^('":\\s]*)`, "gm"))) add(n, { version: m[1]!, from: "pnpm-lock.yaml", resolved: true });
  const yarn = await source.readFile(join(root, "yarn.lock"));
  if (yarn) for (const n of names) for (const m of yarn.matchAll(new RegExp(`^"?${esc(n)}@[^\\n]*:\\n\\s+version:? "?(\\d+\\.\\d+\\.\\d+[^"\\s]*)`, "gm"))) add(n, { version: m[1]!, from: "yarn.lock", resolved: true });
  for (const n of names) {
    if (out[n]!.length) continue;
    for (const d of [root, ...(await workspaceDirs(source, root)).map((w) => join(root, w))]) {
      const t = await source.readFile(join(d, "package.json"));
      if (!t) continue;
      try {
        const j = JSON.parse(t) as Record<string, Record<string, string> | undefined>;
        for (const field of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
          const range = j[field]?.[n];
          const v = typeof range === "string" ? /(\d+\.\d+\.\d+)/.exec(range)?.[1] ?? /(\d+\.\d+)/.exec(range)?.[1]?.concat(".0") : undefined;
          if (v) add(n, { version: v, from: `${join(d, "package.json")} (${range})`, resolved: false });
        }
      } catch {
        /* not JSON */
      }
    }
  }
  return out;
}

/**
 * Whether SQL compiled with `bundled` can stand in for `project`: the same major version,
 * and for 0.x releases the same minor, which is where these libraries make breaking changes.
 */
export function sameCompileLine(bundled: string, project: string): boolean {
  const a = /^(\d+)\.(\d+)/.exec(bundled);
  const b = /^(\d+)\.(\d+)/.exec(project);
  if (!a || !b) return false;
  return a[1] === b[1] && (a[1] !== "0" || a[2] === b[2]);
}
