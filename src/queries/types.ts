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
  | "kysely-sql";

/** How a construct was recognized, including constructs Crashpad recognizes but cannot resolve. */
export type DiscoveryVia = QueryVia | "prisma-model" | "drizzle-relational" | "unrecognized-client";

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

export interface QueryDiscovery {
  queries: DiscoveredQuery[];
  unsupported: UnsupportedQuery[];
  /** Files and directories not scanned, with the reason (dependencies, migrations, tests, limits). */
  excluded: ExcludedEntry[];
  filesScanned: number;
  /** Set when a traversal limit stopped discovery early. */
  stoppedEarly: string | null;
  /** Database clients recognized, e.g. "pg Pool in src/db.ts". */
  clients: string[];
  limits: DiscoveryLimits;
  /** @prisma/client versions the project depends on (empty or absent: not a Prisma project). */
  prismaClient?: string[];
}
