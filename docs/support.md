# Support and coverage

What Crashpad 0.5.0-beta.1 checks, for which projects, and how that was tested. The same information is on the service's `/support` page. This is about compatibility. It isn't a service-status page: the hosted setup service has no public uptime monitoring.

## What a check does

1. **Builds the baseline database.** It applies the baseline commit's migrations to a disposable PostgreSQL database and fills it with deterministic synthetic rows generated from the schema (or loads your seed file).
2. **Clones it,** and applies only the pull request's new migrations to the clone. The new migrations therefore transform the same data, which shows data loss and failed transformations.
3. **Runs your application's queries.** Queries found in the baseline source run on both databases with the same inputs. Queries that are new in the pull request run on the migrated database. Every execution is one statement in a transaction that is rolled back, with a statement timeout and a row limit.
4. **Compares the results:**
   - success versus PostgreSQL error;
   - result column names and types;
   - rows, compared as a multiset; ordering differences aren't counted, because ORDER BY can leave ties;
   - affected rows, and what a write leaves in its table.

   Values that differ between two identical baseline runs, such as `now()`, `random()` or generated ids, are excluded from the comparison and named in the report.
5. **Measures migration effects** on the cloned data:
   - removed tables and columns, with how many values were lost;
   - type changes and changed values;
   - table rewrites;
   - the table locks the migration's transaction held;
   - duration.

   Statement warnings (what a statement is known to do) are kept separate from these observations.
6. **Checks startup,** when the project has a start script.

API contract, permission and workflow scenarios are optional extras.

## Tested versions

- **PostgreSQL 13, 14, 15, 17 and 18:** the database engine tests run on each in CI ([workflow](../.github/workflows/ci.yml), job "Database engine on PostgreSQL N").
- **PostgreSQL 16:** the full test suite, locally and in CI.
- **Node.js:** 22.18 or later. CI runs Node 22 and 24.
- **Not tested:** PostgreSQL 12 or older, and Windows.

## Migration formats

- **Plain SQL directories:** `db/migrations`, `migrations`, `sql/migrations`, `database/migrations`. They're applied in filename order and must be up-only.
- **Prisma migrations:** `prisma/migrations` next to `prisma/schema.prisma`, or `migrations/` next to `schema.prisma`, as in monorepo packages.
- **Drizzle generated SQL migrations:** `drizzle/` with `meta/_journal.json`. A Drizzle schema without migrations gets a schema-compatibility comparison instead.
- **Not supported:**
  - JavaScript or TypeScript migrations: Knex, node-pg-migrate, TypeORM, MikroORM, Payload;
  - dbmate-style files with down sections;
  - down migrations.

## Queries Crashpad finds and runs

Discovery is static. Files are parsed with `@babel/parser`, never imported. Builder chains are compiled by a small evaluator that calls only Crashpad's own copies of kysely and drizzle-orm. Application functions are never called.

| Pattern | Supported |
|---|---|
| node-postgres (`pg`) | `pool.query(text, values)`, clients from `pool.connect()`, `{ text, values }` objects, functions that pass their arguments straight to `query` |
| postgres.js | tagged templates (interpolations become parameters), `sql.unsafe(text, values)` |
| Prisma Client raw | `$queryRaw\`…\``, `$executeRaw\`…\``, `$queryRawUnsafe`, `$executeRawUnsafe`; `$kysely` chains from prisma-extension-kysely |
| Drizzle | query-builder chains, relational queries, `db.execute(sql\`…\`)`, compiled against tables rebuilt from the schema module's `pgTable` declarations; `casing` option honoured |
| Kysely | query-builder chains, expression-builder callbacks, `sql\`…\`.execute(db)`; CamelCasePlugin, DeduplicateJoinsPlugin, WithSchemaPlugin, ParseJSONResultsPlugin, HandleEmptyInListsPlugin |
| `.sql` files | statements outside migration folders, `$1…$n` parameters; schema and seed scripts are skipped |

SQL text is resolved when it's a literal, a constant (also one imported from another module), or a template without runtime values. Clients are followed across modules, CommonJS `require`, tsconfig path aliases and workspace packages. They're also followed through singleton helpers such as `remember("db", () => new PrismaClient())`; there, Crashpad assumes the helper returns what the function creates, and the report says so.

Each parameter's value comes from a fixed order, and the report names which was used:
1. the value written in the source;
2. an existing value from the generated data, for the column the parameter is compared with, or for the parent table of a foreign key;
3. a value of the type PostgreSQL infers.

Values of password, secret or token-like columns are redacted.

Traversal limits: 4,000 files, 512 KiB per file, 40 MiB in total, 14 directory levels and 2,000 queries. The scan skips:
- dependencies and build output;
- tests, examples and documentation;
- migration folders.

## Found but not tested

Every report lists these with the file, line and reason. They're never counted as passing.

- **Prisma model calls** (`findMany`, `update`, …): Prisma's query engine writes that SQL at runtime.
- **SQL built at runtime:**
  - concatenation with variables;
  - table or column names from variables;
  - `Prisma.sql` and `Prisma.join` fragments;
  - postgres.js fragments and helpers.
- **Builder queries Crashpad can't follow:** queries built over several statements (a `let` variable extended conditionally), and chains that call your own helper functions.
- **Unrecognized clients:**
  - class fields;
  - dependency injection;
  - other libraries: TypeORM, MikroORM, Sequelize, Knex, pg-promise.

  SQL passed to an unrecognized `query()` is listed as such.
- **Queries that don't run on the baseline database** with Crashpad's generated inputs.

## Generated data

Generated from the catalog:
- column types and lengths, nullability and defaults;
- identity and generated columns;
- primary keys, unique constraints and unique indexes;
- foreign keys, including composite ones;
- enums, domains and `CHECK (col IN (…))` lists.

Each table gets several rows, including boundary values (type maximums, maximum lengths, Unicode text) and NULLs. Text values include the table's name, so unrelated tables don't share values by accident.

Rows are inserted parent-first, with every constraint and trigger active. When PostgreSQL rejects a row:
- it's retried with plainer values;
- for a CHECK constraint, it's retried with the nullable columns that constraint mentions set to NULL;
- otherwise it's reported.

Also reported:
- cycles of required foreign keys;
- types without a generator, such as ranges, geometry and custom base types.

**Known limitation:** synthetic rows can break rules your application enforces but the schema doesn't. For example, two columns that must never share a value, or a row that must reference an owner. A migration can then fail on Crashpad's data but not on yours. The [backtests](backtests/README.md) record such false positives.

## Measured installation time

On one machine (an Apple Silicon Mac, Node 26, local PostgreSQL 16, 2026-11-30):
- `npm install` of the packed archive into an empty project, with an empty npm cache, took 10.3 s and added 43 packages (42 MB);
- the first `crashpad check` of the [recorded example](../examples/rename-column) took 2.8 s.

That's one measurement, not a guarantee: install time depends on your network, and check time depends on your migrations and number of queries. The Documenso backtests took about two minutes each, most of it reading 1,100 files from Git.

## Current limitations

- A result is evidence for the synthetic data and inputs used, not for every production value.
- Durations and locks are measured on a small, idle, synthetic database. They don't predict production timing or downtime.
- Builder queries are compiled with Crashpad's bundled kysely and drizzle-orm versions, which can differ from your installed versions.
- No performance, query-plan or production-data checks, and no security audit.
- The package isn't on npm yet; see [releases](releases/).

## Validation

- **Tests:** [`test/`](../test) runs against real PostgreSQL and real Git repositories. GitHub's API is faked in the service tests.
- **Backtests:** [historical backtests](backtests/README.md) on real public repositories, with failures, false positives and unsupported projects recorded next to the results.
- **Recorded example:** [a recorded check](../examples/rename-column/recorded-report.md), with the script that reproduces it.
