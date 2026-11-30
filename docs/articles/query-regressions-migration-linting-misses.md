# Catching application-query regressions that migration linting can miss

*Draft for review. Not published. Numbers come from Crashpad 0.5.0-beta.1 and the evidence files linked below.*

A migration can be valid SQL, apply cleanly, and still break the application that deploys alongside it. The migration is fine in isolation. What breaks is the relationship between the new schema and queries written against the old one, or between the new schema and data that already exists.

Reading the migration file is useful, and many destructive statements can be flagged that way. But a migration file doesn't say which application queries depend on the column it renames, or which existing rows violate the constraint it adds. This article describes a different, complementary check: run the application's own queries against the database before and after the migration, on the same data, and compare. It covers how Crashpad does that, what it can't do, and what happened when it was pointed at real history.

## Two worked examples

**A rename the application still uses.** The [recorded example](../../examples/rename-column/recorded-report.md) has this query in `src/orders.js`:

```sql
SELECT o.id, o.total_cents, c.full_name
  FROM orders o JOIN customers c ON c.id = o.customer_id
 WHERE c.id = $1 ORDER BY o.placed_at DESC
```

The pull request's migration renames `customers.full_name` to `display_name`. The SQL is unremarkable, and a rename is often intentional. Crashpad reports that the query worked on the baseline database and now fails with `undefined_column (42703): column c.full_name does not exist`. It gives the file and line, and the input it used (`$1 = 1`, taken from a generated `customers` row). Separately, it reports that three non-null `full_name` values are gone from the cloned data, and that the migration held `AccessExclusiveLock` on `customers` and `orders`.

**A migration that fails on existing data.** Documenso's `20250522054050_add_organisations` migration creates an organisation group for every team. Users upgrading self-hosted instances [reported](https://github.com/documenso/documenso/issues/1880) that it failed:

```
null value in column "organisationId" of relation "OrganisationGroup" violates not-null constraint
```

A Documenso contributor diagnosed the cause in that thread: teams without a subscription weren't handled. Nothing in the migration's DDL is wrong on its own terms. It fails only when the database holds a team with no subscription, which a fresh database used in CI doesn't. The backtest section below describes how Crashpad reproduced this after tuning its data generator on this very case, and what that does and doesn't show.

## The method

### 1. Build the baseline, then clone it

For each pull request, Crashpad creates a disposable PostgreSQL database and applies the baseline commit's migrations. Supported formats are plain SQL directories, Prisma migrations and Drizzle's generated SQL. It then fills that database with generated rows (described below), or loads the project's seed file if it has one.

Then it clones the populated database with `CREATE DATABASE … TEMPLATE`. PostgreSQL copies the template database, including its data and sequence positions ([CREATE DATABASE](https://www.postgresql.org/docs/current/sql-createdatabase.html)). Only the pull request's new migrations are applied to the clone.

The order matters. Building two empty schemas independently, one per version, and comparing them would never show a migration that drops a column's data, fails on existing rows, or transforms values incorrectly. Applying the migrations to a copy of populated data makes them do what they'd do in production, on smaller data.

### 2. Find the application's queries without running the application

Crashpad parses the project's JavaScript and TypeScript with `@babel/parser`. It never imports a module. It recognizes database clients by import and follows them:
- across modules and CommonJS `require`;
- through tsconfig path aliases and monorepo workspace packages;
- through singleton helpers like `remember("prisma", () => new PrismaClient())`. That last step is an assumption about what the helper returns, and the report says so.

It then extracts four kinds of query:

- **Raw SQL:** node-postgres `query(text, values)`, including functions that pass their arguments straight through; postgres.js tagged templates; Prisma's `$queryRaw` and `$executeRaw`; and `.sql` files outside migration folders.
- **Kysely and Drizzle chains:** compiled to the SQL those libraries would generate, by running Crashpad's own copies of the libraries. A small evaluator walks the chain and evaluates literals, constants, object and array literals, and callbacks such as Kysely's `(eb) => eb("age", ">=", min)`. It calls only library functions. Any call to an application function stops the evaluation, and the construct is reported as unsupported. For Drizzle, the tables are rebuilt by evaluating only the `pgTable(...)` declarations in the schema module, with the real `drizzle-orm/pg-core` builders, so `displayName: text("display_name")` compiles to `"display_name"`. The compiled SQL is only trusted when the project uses the same release line of the library as Crashpad (the same major version, and the same minor for 0.x), read from its lockfile or package.json. A Drizzle `casing` option or Kysely configuration that's only known at runtime stops the evaluation instead of being assumed absent.
- **Runtime values** (function parameters, request data, mutable variables) become opaque placeholders. The library turns them into bound parameters, and Crashpad reports each one as a runtime input. If a placeholder ends up inside the SQL text, a table or column name depends on runtime data, and the query is reported rather than guessed.
- **Prisma model calls** (`prisma.user.findMany(...)`) are reported but not tested. Prisma's query engine produces that SQL at runtime, and reconstructing it from method names would be guessing.

Every extracted statement is parsed with libpg_query, PostgreSQL's own parser compiled to WebAssembly ([libpg_query](https://github.com/pganalyze/libpg_query)). Its source location is kept. Statements that aren't SELECT, INSERT, UPDATE, DELETE or MERGE are reported; transaction control like `BEGIN` is ignored. Quoted identifiers survive intact because they're never rewritten: the SQL that runs is the SQL that was found or compiled.

Each discovered query ends up in exactly one bucket:
- **found and tested**;
- **found but unsupported**, with a reason;
- **couldn't execute at baseline** with the generated inputs;
- **inconclusive**: a timeout or the row limit.

Files and folders excluded from discovery are listed too. Only tested queries can pass.

### 3. Choose inputs once

A query with `$1` needs a value. Crashpad picks values before either database runs the query, and uses the same values on both. The sources, in order:
1. a value written in the source;
2. an existing value from the generated data, for the column the parameter is compared with, or for the referenced column when the parameter is inserted into a foreign key;
3. a value of the type PostgreSQL infers.

The inferred type comes from preparing the statement and reading `pg_prepared_statements.parameter_types` ([pg_prepared_statements](https://www.postgresql.org/docs/current/view-pg-prepared-statements.html)). Sampling real rows matters: `WHERE id = $1` with an invented id returns nothing and compares nothing. Values of columns named like passwords or tokens are redacted in reports.

### 4. Generated data, with constraints on

Data generation reads the catalog:
- column types and lengths, nullability and defaults;
- identity and generated columns;
- primary keys, unique constraints and unique indexes;
- foreign keys, including composite ones;
- enums, domains and simple `CHECK (col IN (…))` lists.

Tables are filled parent-first. A cycle of foreign keys is broken at a nullable column, which is filled in afterwards. A cycle of required foreign keys is reported.

Each table gets several rows, chosen to vary:
- a typical row;
- a boundary row (the type's maximum value, the column's maximum length, non-ASCII text);
- a row with NULLs where allowed;
- an alternate row.

Every insert runs inside its own savepoint, with all constraints and triggers active. When PostgreSQL rejects a row:
- it's retried with plainer values;
- for a CHECK constraint, it's retried with the nullable columns that constraint mentions set to NULL (this handles "exactly one of these two columns" rules);
- otherwise it's reported.

Nothing is disabled to make data fit.

Boundary rows earn their place. In the [second recorded example](../../examples/narrow-type/recorded-report.md), a migration narrows `total_cents` from `bigint` to `integer`. The migration fails with `integer out of range`, because the boundary row holds the `bigint` maximum. Whether any production row is that large is a question about production data. What the generated data showed is that the migration doesn't handle the full range of the column it changes.

### 5. Compare without mistaking noise for regressions

Each query runs as one statement in a transaction that is always rolled back, so queries can't contaminate each other. It runs with a statement timeout ([statement_timeout](https://www.postgresql.org/docs/current/runtime-config-client.html#GUC-STATEMENT-TIMEOUT)) and a row limit enforced with a cursor. The comparison covers:

- success versus PostgreSQL error, with the error's code and message;
- result column names and types, so a type change from `bigint` to `integer` is reported even when the values are the same;
- rows, as a multiset. With `ORDER BY`, a change in order alone isn't counted, because ties can legitimately reorder, especially after a migration rewrites a table;
- for writes, the affected row count and the target table's contents just before rollback.

Nondeterminism is handled by measurement, not by a list of functions. Every query runs twice on the baseline. Result columns, or stored values for writes, that differ between those two identical runs are excluded from the comparison and named in the report. That covers `now()`, `random()`, sequence values and column defaults, without guessing which expressions are volatile.

### 6. Observe what the migration did

Before applying the new migrations, Crashpad snapshots every table in the clone:
- row count;
- each column's type and number of non-null values;
- the table's storage file (`pg_relation_filenode`);
- each row's values by primary key.

After the migrations, it snapshots again and reports facts:
- removed tables and columns, and how many values were lost;
- type changes;
- per-column counts of rows whose value changed;
- tables whose storage file changed, meaning they were rewritten. Changing a column's type generally rewrites the table ([ALTER TABLE](https://www.postgresql.org/docs/current/sql-altertable.html)).

Locks are read from `pg_locks`, inside the migration's own transaction, just before it commits. PostgreSQL holds table-level locks until the end of the transaction ([Explicit locking](https://www.postgresql.org/docs/current/explicit-locking.html)), so that list is complete for a migration that runs as one transaction. A second connection also samples locks, for scripts that can't. An earlier version relied only on sampling. In CI it missed an `AccessExclusiveLock` on PostgreSQL 17 because the migration finished between samples. That's why the in-transaction read became the primary measurement.

These observations are separate from **statement warnings**, which come from reading the SQL ("renames column full_name to display_name"; "creates an index without CONCURRENTLY"). Neither is a judgement: a destructive change can be exactly what was intended. And neither is a production prediction. A lock held for 15 ms on four synthetic rows says nothing about how long it would be held on a large table under load.

## Results on real history

The backtest harness runs Crashpad's database area on pinned commits of public repositories and writes the raw report next to each case ([docs/backtests](../backtests/README.md)). The candidate projects named at the start of this work were Cal.com, Documenso, Medusa, Payload and Twenty. Checking their actual formats first:

- **Twenty, Medusa and Payload** use TypeScript migrations (TypeORM-era upgrade commands, MikroORM, and Payload's generated migrations). Crashpad doesn't execute those, so they're unsupported projects.
- **Cal.com's** candidate bugs found in its issue tracker were either Prisma model queries, which Crashpad doesn't test, or reports on PostgreSQL 11, which is older than anything Crashpad supports.
- **Documenso** (Prisma SQL migrations) was supported, and the case above came from it.

**Documenso #1880: a tuned reproduction of a known issue.** The first run, against the commit that adds the migration (`e6dc237`, PR #1820), failed with a different error: a duplicate `Team.url`. The migration creates a personal team per user, reusing the user's `url`. Crashpad had generated the same text for a user's `url` and a team's `url`. The Documenso application checks that the two never collide (`create-team.ts`, `update-public-profile.ts`), but the schema doesn't. That run was a false positive. The generator now includes the table name in generated text, so unrelated tables don't share values.

The second run failed on `ApiToken.teamId`. Crashpad had generated tokens with neither a user nor a team, which the application never creates. Another false positive. Generated rows now keep at least one reference when a table has several optional references. The same investigation added the CHECK-constraint retry described above, after `Subscription` rows couldn't satisfy an "exactly one owner" rule.

The third run failed with the reported error. To check it was the same cause, not just the same message:
- in Crashpad's generated baseline, all four teams had no subscription;
- after applying the workaround SQL posted in #1880 to a copy of that baseline, both candidate migrations applied cleanly.

This is a reproduction of a bug that was already known, not a detection. The generator was changed three times while looking at this case, so the result isn't blind. Upstream Documenso didn't change the migration: the issue was closed without a code fix, and a downstream fork added pre-upgrade SQL. So there's no fixed commit to rerun.

It's also worth being exact about what Crashpad showed. Rerun on a database with no rows, the migration applies, so Crashpad reports a failure that occurs only with its synthetic rows, of unknown application validity. That teams without a subscription exist in real installations comes from the users' reports, not from Crashpad.

**Controls.** Four later Documenso commits that add migrations, with no upgrade failure reports found, were run with the final generator. Nothing was changed in response to them:

| Control | Outcome |
|---|---|
| #1797 | Passed: 3 of 3 compared queries the same |
| #2040 | Passed: 3 of 3 compared queries the same |
| #1895 | Exit 2: the new migration sorts before an existing one, so deployed databases apply it out of order. Crashpad treats that as blocking. |
| #2025 (envelopes) | Failed only on synthetic data, of unknown application validity. Generated `Document` and `Template` rows shared a `DocumentData` row, which the schema allows. Every first-party code path we found creates a separate row, but the server doesn't forbid sharing one through its API, and no user reports were found. Neither a demonstrated bug nor a demonstrated false positive. |

**Query coverage on a Prisma codebase is very low.** At the #1880 baseline, discovery found 704 query sites. Only 2, both `$queryRaw`, were tested. 696 were Prisma model calls, which Crashpad doesn't test. The other 6 were Kysely chains through `prisma.$kysely`, compiled with kysely 0.29 while Documenso resolves 0.26.3, so they aren't trusted either. On the passing controls, 3 queries were compared and each behaved the same. On this project, Crashpad mostly shows whether migrations apply to generated data.

## What this can't establish

- **It can't establish the absence of bugs.** A passing query passed for the generated inputs. Production data has distributions and edge cases that a few generated rows per table don't.
- **Synthetic data has false positives.** The schema doesn't encode every rule the application maintains. Two of the three Documenso failures that weren't the reported bug came from that. The third, envelopes, is of unknown validity: neither a demonstrated bug nor a demonstrated false positive. Crashpad labels a migration failure that occurs only with generated rows as such.
- **Static discovery can't resolve everything.** In particular: runtime-composed SQL, ORM engines that generate SQL at runtime, query builders extended over several statements, and clients behind dependency injection. These are listed in every report, never counted.
- **Library versions must match.** Builder SQL is compiled with Crashpad's bundled kysely and drizzle-orm, and is tested only when the project uses the same release line. Otherwise it's listed as not tested.
- **No production predictions.** Durations, locks and rewrites observed on a small idle database don't predict production downtime.

The useful property is narrower than "catches migration bugs". When a pull request's migrations change how the application's existing queries behave on the same data, Crashpad shows exactly which query, with which input, and what PostgreSQL said. When it can't check something, it says so.
