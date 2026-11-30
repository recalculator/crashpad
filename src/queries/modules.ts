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

/** tsconfig/jsconfig `paths` aliases, e.g. "@/*" → ["src/*"]. */
export interface PathAliases {
  baseDir: string;
  paths: Array<{ prefix: string; wildcard: boolean; targets: string[] }>;
}

function stripJsonComments(t: string): string {
  return t.replace(/("(?:\\.|[^"\\])*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (m, s) => s ?? "").replace(/,\s*([}\]])/g, "$1");
}

export async function readAliases(source: Source, root: string): Promise<PathAliases[]> {
  const out: PathAliases[] = [];
  const configs: string[] = [];
  const join = (d: string, n: string) => (d === "." ? n : `${d}/${n}`);
  for (const n of ["tsconfig.json", "jsconfig.json"]) configs.push(join(root, n));
  // Workspace packages: one level under common monorepo folders.
  for (const ws of ["apps", "packages", "services", "libs"]) {
    for (const d of (await source.listDirs(join(root, ws))) ?? []) for (const n of ["tsconfig.json", "jsconfig.json"]) configs.push(join(join(root, ws), `${d}/${n}`));
  }
  for (const c of configs) {
    const t = await source.readFile(c);
    if (t === null) continue;
    try {
      const j = JSON.parse(stripJsonComments(t));
      const co = j.compilerOptions ?? {};
      const dir = c.includes("/") ? c.slice(0, c.lastIndexOf("/")) : ".";
      const baseDir = normalize(join(dir, co.baseUrl ?? "."));
      const paths = Object.entries((co.paths ?? {}) as Record<string, string[]>).map(([k, v]) => ({ prefix: k.replace(/\*$/, ""), wildcard: k.endsWith("*"), targets: v.map((x) => x.replace(/\*$/, "")) }));
      if (paths.length || co.baseUrl) out.push({ baseDir, paths });
    } catch {
      /* an unreadable tsconfig only loses alias resolution */
    }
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
      if (!a.paths.length || !a.paths.some((p) => spec.startsWith(p.prefix))) candidates.push(normalize(`${a.baseDir}/${spec}`));
    }
  }
  for (const c of candidates) {
    const bare = c.replace(/\.(js|jsx|mjs|cjs)$/, "");
    const tries = [c, ...CODE_EXT.map((e) => bare + e), ...CODE_EXT.map((e) => `${c}/index${e}`)];
    for (const t of tries) if (files.has(t)) return t;
  }
  return null;
}
