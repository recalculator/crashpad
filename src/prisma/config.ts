import path from "node:path";
import type { Source } from "../source.ts";
import { parseModule, type AstNode } from "../queries/modules.ts";

/**
 * Prisma's configuration file (prisma.config.ts, Prisma 6.6+; required in practice by Prisma
 * 7), read statically. It's project code (it often loads .env files and reads
 * DATABASE_URL), so it is parsed, never run. Only `schema` and `migrations.path` are read,
 * and only in forms whose value is known without running anything: a string literal, or
 * path.join/path.resolve over __dirname / import.meta.dirname and string literals.
 * Paths are resolved against the config file's folder, as Prisma does.
 */

export const PRISMA_CONFIG_FILES = ["prisma.config.ts", "prisma.config.mts", "prisma.config.cts", "prisma.config.js", "prisma.config.mjs", "prisma.config.cjs", ".config/prisma.ts", ".config/prisma.js"];

export interface PrismaConfigRead {
  /** Repository-relative path of the config file. */
  file: string;
  /** Repository-relative schema path (file or folder), when readable. */
  schema?: string;
  migrations?: string;
  /** Settings present but not readable statically, with why. */
  unreadable: string[];
}

const join = (d: string, n: string) => (d === "." || d === "" ? n : `${d}/${n}`);

export async function readPrismaConfig(source: Source, dir: string): Promise<PrismaConfigRead | null> {
  for (const name of PRISMA_CONFIG_FILES) {
    const file = join(dir, name);
    const text = await source.readFile(file);
    if (text === null) continue;
    const out: PrismaConfigRead = { file, unreadable: [] };
    const m = parseModule(file, text);
    if (!m.ast) {
      out.unreadable.push(`${file} couldn't be parsed`);
      return out;
    }
    const obj = configObject(m.ast);
    if (!obj) {
      out.unreadable.push(`${file} doesn't export a configuration object Crashpad can read`);
      return out;
    }
    const base = path.posix.dirname(file) === "." ? "" : path.posix.dirname(file);
    const value = (n: AstNode | undefined, what: string): string | undefined => {
      if (!n) return undefined;
      const v = staticPath(n, base);
      if (v === null) {
        out.unreadable.push(`${what} in ${file} is computed in a way Crashpad doesn't evaluate`);
        return undefined;
      }
      if (v.startsWith("..")) {
        out.unreadable.push(`${what} in ${file} points outside the repository`);
        return undefined;
      }
      return v;
    };
    out.schema = value(prop(obj, "schema"), "schema");
    const mig = prop(obj, "migrations");
    if (mig?.type === "ObjectExpression") out.migrations = value(prop(mig, "path"), "migrations.path");
    else if (mig) out.unreadable.push(`migrations in ${file} isn't an object Crashpad can read`);
    return out;
  }
  return null;
}

/** The exported configuration object: export default defineConfig({ … }) / export default { … } / module.exports = …, possibly through a const. */
function configObject(ast: AstNode): AstNode | null {
  const body = ast.program.body as AstNode[];
  const consts = new Map<string, AstNode>();
  for (const st of body) {
    if (st.type === "VariableDeclaration") for (const d of st.declarations) if (d.id.type === "Identifier" && d.init) consts.set(d.id.name, d.init);
  }
  const unwrap = (e: AstNode | null | undefined, depth = 0): AstNode | null => {
    if (!e || depth > 5) return null;
    if (e.type === "ObjectExpression") return e;
    if (e.type === "TSAsExpression" || e.type === "TSSatisfiesExpression" || e.type === "ParenthesizedExpression") return unwrap(e.expression, depth + 1);
    if (e.type === "CallExpression" && e.callee.type === "Identifier" && e.callee.name === "defineConfig") return unwrap(e.arguments[0], depth + 1);
    if (e.type === "Identifier") return unwrap(consts.get(e.name), depth + 1);
    return null;
  };
  for (const st of body) {
    if (st.type === "ExportDefaultDeclaration") return unwrap(st.declaration);
    if (st.type === "ExpressionStatement" && st.expression.type === "AssignmentExpression") {
      const l = st.expression.left;
      if (l.type === "MemberExpression" && l.object.type === "Identifier" && l.object.name === "module" && l.property.name === "exports") return unwrap(st.expression.right);
    }
  }
  return null;
}

function prop(obj: AstNode, name: string): AstNode | undefined {
  for (const p of obj.properties as AstNode[]) {
    if (p.type === "ObjectProperty" && !p.computed && (p.key.name ?? p.key.value) === name) return p.value;
  }
  return undefined;
}

/** A path known statically, relative to the repository root; null when it isn't. */
function staticPath(n: AstNode, base: string): string | null {
  const norm = (p: string) => path.posix.normalize(p.replace(/\/$/, "")) || ".";
  if (n.type === "StringLiteral") return norm(path.posix.isAbsolute(n.value) ? "../absolute" : path.posix.join(base || ".", n.value));
  if (n.type === "TemplateLiteral" && n.expressions.length === 0) return norm(path.posix.join(base || ".", n.quasis[0].value.cooked));
  if (n.type === "CallExpression" && n.callee.type === "MemberExpression" && n.callee.object.type === "Identifier" && n.callee.object.name === "path" && ["join", "resolve"].includes(n.callee.property.name)) {
    const parts: string[] = [];
    for (const [i, a] of (n.arguments as AstNode[]).entries()) {
      const isDir = (a.type === "Identifier" && a.name === "__dirname") || (a.type === "MemberExpression" && a.object.type === "MetaProperty" && a.property.name === "dirname");
      if (i === 0 && isDir) {
        parts.push(base || ".");
        continue;
      }
      if (a.type === "StringLiteral") parts.push(a.value);
      else return null;
    }
    // path.resolve without a leading __dirname resolves against the working directory, which isn't known.
    if (n.callee.property.name === "resolve" && !((n.arguments[0]?.type === "Identifier" && n.arguments[0].name === "__dirname") || n.arguments[0]?.type === "MemberExpression")) return null;
    return norm(path.posix.join(...(parts.length ? parts : ["."])));
  }
  return null;
}
