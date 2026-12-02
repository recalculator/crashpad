import { LOGO_INLINE_SVG } from "./brand.ts";
import { VERSION } from "../version.ts";

/**
 * The public support and coverage page (GET /support): what Crashpad supports and how that
 * was tested. It is static and makes no claim about the hosted service's availability.
 * Keep it consistent with docs/support.md.
 */

const REPO = "https://github.com/recalculator/crashpad";
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const li = (items: string[]) => `<ul class="plain">${items.map((i) => `<li>${i}</li>`).join("")}</ul>`;
const code = (s: string) => `<code>${esc(s)}</code>`;

export const SUPPORT_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Crashpad: support and coverage</title>
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<link rel="stylesheet" href="/setup/app.css">
</head>
<body>
<header class="top">
  <a class="brand" href="/setup">${LOGO_INLINE_SVG}<span>Crashpad</span><span class="beta">Beta</span></a>
</header>
<main id="main" class="doc">
  <h1>Support and coverage</h1>
  <p class="lede">What Crashpad ${esc(VERSION)} checks, for which projects, and how that was tested. This page is about compatibility. It is not a service-status page: the hosted setup service has no public uptime monitoring, so nothing here says whether it is up.</p>

  <p class="lede"><strong>Prisma projects (narrow beta):</strong> Prisma model calls are run through Prisma's own engine for @prisma/client 4.7 through 7.x on PostgreSQL, for the supported clients, options, extensions and arguments. In a release evaluation on six mechanically selected projects, three compared calls (153, 540 and 6), and the evaluation didn't meet its coverage criterion. Results use synthetic data and inputs, and don't show coverage of Prisma projects in general or production safety.</p>

  <h2>What a check does</h2>
  ${li([
    "Builds the baseline database from the baseline commit's migrations, fills it with deterministic synthetic rows generated from the schema (or loads your seed file), clones it, and applies only the pull request's new migrations to the clone.",
    "Runs the application queries it found in the baseline source on both databases with the same inputs, and the queries that are new in the pull request on the migrated database. It compares errors, result column names and types, rows, affected rows and what a write leaves in its table.",
    "Measures what the migrations did to the cloned data: removed tables and columns with the values lost, type changes, changed values, table rewrites, the locks the migration held, and duration.",
    "Checks that the application still starts, when it has a start script. API contracts, permission and workflow scenarios are optional extras.",
  ])}

  <h2>Tested versions</h2>
  ${li([
    `PostgreSQL 13, 14, 15, 17 and 18: the database engine tests run on each in CI (${`<a href="${REPO}/blob/main/.github/workflows/ci.yml">workflow</a>`}). PostgreSQL 16: the full test suite.`,
    "Node.js 22.18 or later (CI runs Node 22 and 24).",
    "Not tested: PostgreSQL 12 or older, Windows, managed-database extensions beyond what migrations create.",
  ])}

  <h2>Migration formats</h2>
  ${li([
    `Plain SQL directories (${code("db/migrations")}, ${code("migrations")}, ${code("sql/migrations")}, ${code("database/migrations")}), applied in filename order, up-only.`,
    `Prisma migrations: ${code("prisma/migrations")} next to ${code("prisma/schema.prisma")}, or ${code("migrations/")} next to ${code("schema.prisma")} (monorepo packages).`,
    `Drizzle generated SQL migrations (${code("drizzle/")} with ${code("meta/_journal.json")}). Drizzle schemas without migrations get a schema-compatibility comparison instead.`,
    "Not supported: JavaScript or TypeScript migrations (Knex, node-pg-migrate, TypeORM, MikroORM, Payload), dbmate-style files with down sections, and down migrations.",
  ])}

  <h2>Queries Crashpad finds and runs</h2>
  ${li([
    `node-postgres (${code("pg")}): ${code("pool.query(text, values)")}, clients from ${code("pool.connect()")}, ${code("{ text, values }")} objects, and functions that pass their arguments straight to ${code("query")}.`,
    `postgres.js: tagged templates and ${code("sql.unsafe(text, values)")}.`,
    `Prisma Client raw queries: ${code("$queryRaw`…`")}, ${code("$executeRaw`…`")} and their ${code("Unsafe")} forms.`,
    "Prisma Client model calls (beta), @prisma/client 4.7 to 7.x: run through Prisma's own engine, with Prisma Client generated at your exact version from the baseline schema (project generators never run), in a rolled-back transaction on both databases; Prisma 7 and the query compiler through @prisma/adapter-pg. Recognized clients: new PrismaClient() through imports and tsconfig aliases, clients returned by project functions or held in exported objects, injected classes that extend PrismaClient. Runtime values are synthetic inputs listed in each finding. A write whose stored rows couldn't be captured completely is inconclusive.",
    "Drizzle query builder chains, relational queries and sql templates, compiled with drizzle-orm against tables rebuilt from your schema module's pgTable declarations.",
    `Kysely query builder chains, expression-builder callbacks and sql templates, compiled with kysely (CamelCasePlugin and other SQL-neutral plugins supported), including ${code("$kysely")} chains from prisma-extension-kysely.`,
    "Builder chains are compiled with Crashpad's bundled kysely and drizzle-orm, and tested only when your lockfile (or, without one, package.json) names the same release line: the same major version, and the same minor for 0.x. A Drizzle casing option or Kysely configuration known only at runtime isn't assumed; those queries are listed as not tested.",
    `${code(".sql")} files outside migration folders, with $1…$n parameters.`,
    "Text is resolved when it is a literal, a constant (also imported from another module), or a template without runtime values. Clients are followed across modules, tsconfig path aliases and workspace packages.",
  ])}

  <h2>Found but not tested</h2>
  <p>Listed in every report with the file, line and reason; never counted as passing.</p>
  ${li([
    "Prisma model calls outside the supported configurations: Prisma before 4.7 or 8 and later; extensions whose scope is built at runtime, $use middleware or client options Crashpad can't read; arguments only known at runtime that no direct caller fixes, this.<field> arguments, spreads of runtime objects; repositories past the 4,000-file discovery limit; migrations generated at deploy time or needing a database extension the test PostgreSQL lacks.",
    "Not recognized at all, so in no count: Prisma clients kept only in a runtime cache with no visible initializer, custom dependency-injection providers, or other indirection. When a project depends on @prisma/client and no model call was recognized, the report says so.",
    "Builder chains compiled with a library version incompatible with yours, or whose configuration is only known at runtime.",
    "SQL built at runtime: string concatenation with variables, table or column names from variables, Prisma.sql/Prisma.join fragments, postgres.js fragments and helpers.",
    "Builder queries built over several statements (a let variable extended conditionally), and chains that call your own helper functions.",
    "Clients Crashpad doesn't recognize: class fields, dependency injection, other libraries (TypeORM, MikroORM, Sequelize, Knex, pg-promise). SQL passed to an unrecognized query() is listed as such; other calls on these clients aren't found at all, so they appear in no count. When a project depends on @prisma/client and no Prisma model call was recognized, the report says so.",
    "Queries that don't run on the baseline database with Crashpad's generated inputs.",
  ])}

  <h2>Generated data</h2>
  ${li([
    "Generated from the catalog: column types and lengths, nullability, defaults, identity and generated columns, primary keys, unique constraints and indexes, foreign keys (including composite ones), enums, domains, and CHECK lists; rows include boundary values and NULLs.",
    "Rows are inserted with every constraint and trigger active; a row PostgreSQL rejects is retried and otherwise reported. Cycles of required foreign keys, and types without a generator (ranges, geometry, custom base types), are reported.",
    "Synthetic rows can break rules your application enforces but the schema doesn't (for example two columns that must never share a value). That can make a migration fail on Crashpad's data and not on yours: the backtests record such false positives.",
    "When a migration fails, Crashpad runs it again on a database with no rows. If it applies there, the report says the failure occurs only with the loaded data, and for generated data that its application validity is unknown. If it fails there too, the report says the failure doesn't depend on data.",
  ])}

  <h2>Current limitations</h2>
  ${li([
    "A result is evidence for the synthetic data and inputs used, not for every production value.",
    "Durations and locks are measured on a small, idle, synthetic database. They don't predict production timing or downtime.",
    "Builder queries are tested only with a compatible library release line; when your version can't be found, each query says so.",
    "No performance, query-plan or production-data checks, and no security audit.",
  ])}

  <h2>Validation</h2>
  ${li([
    `<a href="${REPO}/tree/main/test">Tests</a> run against real PostgreSQL and real Git repositories; GitHub's API is faked in service tests.`,
    `<a href="${REPO}/blob/main/docs/backtests/README.md">Historical backtests</a> on real public repositories, with failures, false positives and unsupported projects recorded next to the results.`,
    `<a href="${REPO}/blob/main/examples/rename-column/recorded-report.md">A recorded check</a> and the script that reproduces it.`,
  ])}
</main>
<footer class="foot"><a href="/setup">Set up Crashpad</a> <a href="${REPO}">Source</a></footer>
</body>
</html>
`;
