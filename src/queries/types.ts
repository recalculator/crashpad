/**
 * Application queries found in a project's source, and everything discovery could not
 * resolve. Discovery is static: it reads files, parses them, and compiles query-builder
 * chains with Crashpad's own copies of the builder libraries. It never imports or runs
 * the application's modules.
 */

export type QueryVia =
  | "sql-file"
  | "pg"
  | "postgres-js"
  | "prisma-raw"
  | "drizzle-sql"
  | "drizzle-builder"
  | "kysely-builder"
  | "kysely-sql"
  /** Run through Prisma's own engine (src/prisma), not compiled by Crashpad. */
  | "prisma-model";

/** How a construct was recognized, including constructs Crashpad recognizes but cannot resolve. */
export type DiscoveryVia = QueryVia | "drizzle-relational" | "unrecognized-client";

export interface SourceLoc {
  path: string;
  /** 1-based. */
  line: number;
  /** 1-based. */
  column: number;
}

export type ParamSlot =
  /** A value written in the source. */
  | { kind: "literal"; value: string | number | boolean | null }
  /** A value only known at runtime; `expr` is the source text. Crashpad chooses a test input. */
  | { kind: "runtime"; expr: string };

export interface DiscoveredQuery {
  /** Stable id: via + location + statement index. */
  id: string;
  via: QueryVia;
  origin: SourceLoc;
  sql: string;
  params: ParamSlot[];
  category: "read" | "write";
  /** For builder adapters: which library version compiled the SQL. */
  compiledWith?: string;
}

export interface UnsupportedQuery {
  via: DiscoveryVia;
  origin: SourceLoc;
  /** Short source excerpt of the construct. */
  construct: string;
  reason: string;
  category?: "read" | "write";
}

export interface ExcludedEntry {
  path: string;
  reason: string;
}

export interface DiscoveryLimits {
  maxFiles: number;
  maxFileBytes: number;
  maxTotalBytes: number;
  maxDepth: number;
  maxQueries: number;
}

export const DEFAULT_DISCOVERY_LIMITS: DiscoveryLimits = { maxFiles: 4000, maxFileBytes: 512 * 1024, maxTotalBytes: 40 * 1024 * 1024, maxDepth: 14, maxQueries: 2000 };

/**
 * A Prisma Client model call (`prisma.user.findMany({...})`) reconstructed from source.
 * Crashpad never builds its SQL: Prisma's own engine, at the project's Prisma version,
 * does that when the call is run (src/prisma). `args` is JSON in which values only known
 * at runtime are markers: `{ "$crashpad": "runtime", "n": 0, "expr": "userId" }`;
 * BigInt literals are `{ "$crashpad": "bigint", "v": "1" }`.
 */
export interface PrismaCall {
  /** Stable id: prisma-model + location. */
  id: string;
  origin: SourceLoc;
  /** Client property, e.g. "user" (the model is resolved from the schema when run). */
  model: string;
  action: string;
  args: unknown;
  category: "read" | "write";
  /** Source text of each runtime value, by marker number. */
  runtime: string[];
  /** File where the call's PrismaClient is created; picks the schema in a repository with several. */
  clientAt?: string;
  /** Where that PrismaClient is imported from: "@prisma/client", or the repository path of a generated client. Picks the generator in a schema with several. */
  clientImport?: string;
  /** The call is inside an interactive `$transaction(async (tx) => …)` callback. */
  inTransactionCallback: boolean;
  /** The client's static global omit (PrismaClient option), applied to Crashpad's client too. */
  omit?: unknown;
  /** The client's query extensions (scopes that don't cover this call). Validation reproduces them with identity extensions. */
  exts?: { at: string; query: { model: string; ops: string[] | "*" }[] }[];
  /** The client is extended with @prisma/extension-read-replicas. */
  readReplicas?: boolean;
  /** One of several argument shapes the call can take at runtime (cond ? {…} : {…}); which choices produced it. */
  variant?: { index: number; of: number; choices: string };
  /** model.action + canonical arguments: matches the same call across commits. */
  key: string;
  construct: string;
}

/** What discovery found about the project's Prisma setup (read statically). */
export interface PrismaSetup {
  /** The schema file, or the folder of a multi-file schema; null when none or ambiguous. */
  schemaPath: string | null;
  /** Every schema found (a monorepo can have several; each call uses the one its client's package owns). */
  schemas?: string[];
  /** schema → the package folder it belongs to (nearest folder above it with a package.json). */
  owners?: Record<string, string>;
  schemaProblem?: string;
  /** Versions of @prisma/client the project's lockfiles (or package.json) name. */
  versions: { version: string; from: string; resolved: boolean }[];
}

export interface QueryDiscovery {
  queries: DiscoveredQuery[];
  /** Prisma model calls whose arguments were reconstructed; run through Prisma's engine. */
  prismaCalls?: PrismaCall[];
  prisma?: PrismaSetup;
  unsupported: UnsupportedQuery[];
  /** Files and directories not scanned, with the reason (dependencies, migrations, tests, limits). */
  excluded: ExcludedEntry[];
  filesScanned: number;
  /** Set when a traversal limit stopped discovery early. */
  stoppedEarly: string | null;
  /** Database clients recognized, e.g. "pg Pool in src/db.ts". */
  clients: string[];
  limits: DiscoveryLimits;
}
