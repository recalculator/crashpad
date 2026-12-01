import { discoverNode } from "../discovery/node.ts";
import type { PrismaCall } from "../queries/types.ts";
import type { Source } from "../source.ts";
import { prismaSetup, schemaForCall } from "./project.ts";

/**
 * The Prisma schema/package targets of a repository, enumerated. In a monorepo with several
 * schemas, the database a check builds follows one package's committed migrations. Crashpad
 * doesn't pick one arbitrarily: a target is chosen only when exactly one schema's package has
 * committed migrations; otherwise the candidates are reported with what's missing.
 */
export interface PrismaTarget {
  schema: string;
  /** The package (nearest package.json) that owns the schema. */
  packageDir: string;
  /** Committed migrations Crashpad's discovery found for that package, relative to it. */
  migrations: string | null;
  migrationCount: number;
  /** Reconstructed model calls whose client belongs to this schema. */
  calls: number;
  /** Why discovery found no usable migrations, when it didn't. */
  gaps: string[];
}

export type TargetChoice = { target: PrismaTarget; why: string; candidates: PrismaTarget[] } | { target: null; problem: string; candidates: PrismaTarget[] };

export async function prismaTargets(source: Source, calls: PrismaCall[] = []): Promise<TargetChoice> {
  const setup = await prismaSetup(source, ".");
  const schemas = setup.schemas ?? (setup.schemaPath ? [setup.schemaPath] : []);
  const candidates: PrismaTarget[] = [];
  for (const schema of schemas) {
    const packageDir = setup.owners?.[schema] ?? ".";
    const node = await discoverNode(source, packageDir);
    const db = (node.layer as Record<string, unknown>).database as { migrations?: string; migrationFormat?: string } | undefined;
    let migrationCount = 0;
    if (db?.migrations) {
      const dir = packageDir === "." ? db.migrations : `${packageDir}/${db.migrations}`;
      for (const d of (await source.listDirs(dir)) ?? []) if ((await source.readFile(`${dir}/${d}/migration.sql`)) !== null) migrationCount++;
    }
    const mine = calls.filter((c) => {
      const s = schemaForCall(setup, c.clientAt);
      return "schema" in s && s.schema === schema;
    }).length;
    candidates.push({ schema, packageDir, migrations: db?.migrations ?? null, migrationCount, calls: mine, gaps: node.missing.filter((m) => m.area === "database").map((m) => m.message) });
  }
  if (!candidates.length) return { target: null, problem: setup.schemaProblem ?? "no Prisma schema was found", candidates };
  const withMigrations = candidates.filter((c) => c.migrations && c.migrationCount > 0);
  if (withMigrations.length === 1) {
    const t = withMigrations[0]!;
    return { target: t, why: candidates.length === 1 ? "the repository's only Prisma schema" : `the only one of ${candidates.length} Prisma schemas whose package has committed migrations (${t.packageDir}/${t.migrations}, ${t.migrationCount})`, candidates };
  }
  const list = candidates.map((c) => `${c.schema} (package ${c.packageDir}; ${c.migrations ? `${c.migrationCount} migrations in ${c.migrations}` : "no committed migrations found"}; ${c.calls} calls)`).join("; ");
  if (!withMigrations.length) return { target: null, problem: `no Prisma schema's package has committed migrations Crashpad can use: ${list}. Missing: where the database's migrations are (set database.migrations for the package)`, candidates };
  return { target: null, problem: `several Prisma schemas' packages have committed migrations: ${list}. Missing: which package's migrations the database follows (set the project directory or database.migrations)`, candidates };
}
