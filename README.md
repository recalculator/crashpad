<p align="center">
  <img src="docs/brand/crashpad-logo.svg" alt="Crashpad" width="96">
</p>

# Crashpad

**Catch regressions. Verify repairs.** *(Beta)*

Crashpad tests database changes before they merge. It runs your application's queries against the database before and after a pull request's migrations, using generated data, and reports what breaks and what the migration did to the data. Repairs with Claude are optional.

> **Prisma projects: model calls are tested only in a narrow case.** Crashpad runs Prisma model calls (`findMany`, `update`, …) through Prisma's own engine, at the project's exact Prisma version, only when all of these hold: Prisma 4.7 to 6.x on PostgreSQL; a client created with `new PrismaClient()` and reached through imports; no query or result extension, middleware or query-changing client option; and arguments that can be reconstructed from source. Runtime values are filled with synthetic inputs. On the development project Documenso, 449 of 744 call sites were compared; on Cal.com, none (a query extension). On four repositories pinned before the work began, **none** could be tested: all four use Prisma 7, and two reach their client in ways discovery doesn't follow. See [the evaluation](docs/eval/prisma-heldout/README.md). When a Prisma project's model calls aren't tested, the report says so.

## A real finding

This is abridged from an actual run on [`examples/rename-column`](examples/rename-column). Lines are copied from the report with the Markdown formatting removed, and some lines are left out. The migration renames `customers.full_name` and adds a column; the application code isn't changed. Recorded with [`record.sh`](examples/rename-column/record.sh); the full report is [here](examples/rename-column/recorded-report.md).

```
❌ Crashpad: 1 of 3 check(s) broke (partial coverage; see Coverage) (exit 1)

database:query:pg:src/orders.js:4:3: Read query at src/orders.js:4
Works on the baseline schema, fails after the migration: undefined_column (42703): column c.full_name does not exist

SELECT o.id, o.total_cents, c.full_name
       FROM orders o
       JOIN customers c ON c.id = o.customer_id
      WHERE c.id = $1
      ORDER BY o.placed_at DESC
$1 = "1" (sampled-from-data: customers.id)

Application queries: 2 found in source, 2 compared on both databases, 1 same, 1 different

Migration effects (observed in the disposable database)
- column public.customers.full_name (text) removed: 3 non-null value(s) lost
- locks observed: AccessExclusiveLock on public.orders (db/migrations/002_split_name.sql); AccessExclusiveLock on public.customers (db/migrations/002_split_name.sql)

Statement warnings (from the SQL itself, not observed):
- db/migrations/002_split_name.sql:2: renames column full_name to display_name: queries using the old name fail until the application changes
```

Crashpad found the query in `src/orders.js` without any configuration. It took the query's input from generated data, ran it on both databases, and reported the PostgreSQL error with the query's location.

## What Crashpad checks

For each pull request, against disposable PostgreSQL databases:

1. **Builds the baseline database** from the baseline commit's migrations, and fills it with deterministic synthetic rows generated from the schema (or your seed file).
2. **Clones it** and applies only the pull request's new migrations, so they transform the same data. Two independently built empty schemas would hide data loss and failed transformations.
3. **Runs your application's queries.** Queries found in the baseline source run on both databases with the same inputs; queries new in the pull request run on the migrated database. Each runs as one statement in a transaction that is rolled back, with a timeout and a row limit.
4. **Compares the results:**
   - success versus PostgreSQL error;
   - result column names and types;
   - rows;
   - affected rows, and what a write leaves in its table.

   Values that differ between identical runs, such as `now()` or generated ids, are excluded and named.
5. **Measures the migration's effects:**
   - removed tables and columns, with the values lost;
   - type changes and changed values;
   - table rewrites;
   - the locks it held;
   - duration.

   These are kept separate from warnings derived from the SQL text.
6. **Checks startup** when the project has a start script.

API contracts, permissions and workflow scenarios are optional extras, documented in the [reference](docs/reference.md).

## Install

**Check pull requests on GitHub Actions** (no install on your computer, no Claude account needed):

1. Open the setup page: https://crashpad-ijgj.onrender.com/setup
2. Sign in with GitHub and install the [Crashpad GitHub App](https://github.com/apps/crashpad-checks) on your repositories.
3. Add the workflow file: Crashpad opens a setup pull request, or you add the file yourself on GitHub. Each permission the App asks for is explained in [docs/permissions.md](docs/permissions.md).

**Run it locally.** You need Node.js 22.18 or later, Git, and a PostgreSQL 13+ server where Crashpad may create and drop `crashpad_*` databases. Never point it at production. Crashpad isn't published to npm yet, so build the package from source:

```sh
git clone https://github.com/recalculator/crashpad.git && cd crashpad
npm ci && npm pack                       # → crashpad-0.5.0-beta.1.tgz
npm install -g ./crashpad-0.5.0-beta.1.tgz

cd /path/to/your/project
crashpad check --base main               # compares your branch with main
```

Measured once, on an Apple Silicon Mac with an empty npm cache: installing the archive took 10.3 s, and the example's first check took 2.8 s. Your times will differ ([details](docs/support.md#measured-installation-time)).

## Supported stacks and coverage

- **Projects:** Node.js and TypeScript with PostgreSQL.
- **PostgreSQL:** 13, 14, 15, 16, 17 and 18, tested in CI.
- **Migrations:** plain SQL directories, Prisma migrations, and Drizzle generated migrations. TypeScript or JavaScript migration frameworks (Knex, TypeORM, MikroORM, Payload) aren't supported.
- **Queries found and run:**
  - node-postgres (including wrapper functions);
  - postgres.js;
  - Prisma raw queries: `$queryRaw`, `$executeRaw` and their `Unsafe` forms;
  - Prisma model calls, in the narrow case above, run through Prisma's own engine;
  - Drizzle and Kysely builder chains, including Prisma's `$kysely` extension. They're compiled with Crashpad's bundled kysely and drizzle-orm, and tested only when the project's lockfile or package.json names a compatible version;
  - `.sql` files.

  Clients are followed across modules, tsconfig aliases and workspace packages.
- **Found but not tested:**
  - Prisma model calls outside that case: Prisma 7, extended clients, arguments built by application helpers or chosen at runtime. A client provided by dependency injection or reached through another object's property isn't recognized at all; the report then says no model call was recognized;
  - builder chains whose library version differs from Crashpad's;
  - SQL built at runtime;
  - multi-step builders;
  - unrecognized clients.

  Each is listed with its file, line and reason, and never counted as passing.

The full matrix, with limits and edge cases, is in [docs/support.md](docs/support.md), also served by the setup service at `/support`.

## Backtests on real projects

[docs/backtests](docs/backtests/README.md) records runs on pinned commits of real public repositories, including the failures. To date:

- **Documenso #1880: a tuned reproduction of a known issue, not a blind detection.**
  - Users upgrading self-hosted Documenso reported that its `add_organisations` migration failed ([documenso#1880](https://github.com/documenso/documenso/issues/1880)). Crashpad's run fails with the same error on its generated data, and the workaround posted in the issue makes the migration pass on that data.
  - Crashpad's data generator was changed three times while investigating this case, after two false positives. Both are kept in the record.
  - Upstream never fixed the migration, so there's no fixed commit to rerun.
  - Crashpad classifies the failure as occurring only with synthetic data. It's the users' reports, not Crashpad, that show it happens on real data.
- **Four controls,** run after that tuning with no further changes:
  - two passed, with 3 queries compared in each, all the same;
  - one was inconclusive: a migration that sorts before an existing one;
  - one failed only on synthetic data whose application validity is unknown (envelopes). Every first-party code path we found creates its own `DocumentData` row for each document or template; the server doesn't forbid sharing one, and we found no user reports of the failure.
- **Unsupported or not attempted:**
  - Twenty, Medusa and Payload use TypeScript migrations.
  - Cal.com's candidate bugs were outside the supported scope or tied to PostgreSQL 11.

## Optional: repairs with Claude

When a check fails, **Repair with Claude** starts your own Claude Code cloud task, which uses your subscription; no API key is needed. Crashpad verifies the proposed change independently, against the original expectations. Only after that verification passes does it open a draft fix pull request. Repairs are off unless you connect a task, and automatic repair is opt-in per repository. Locally, `crashpad repair` uses your installed Claude Code. See [docs/cloud.md](docs/cloud.md) and the [reference](docs/reference.md#repairs).

## Limitations

- **Synthetic evidence.** Results come from generated data and generated inputs. A passing query is evidence for those inputs, not for every production value. A failure on synthetic data can also be a false positive, when the data breaks a rule only your application enforces.
- **Static discovery.** Discovery can't follow arbitrary dynamic code. Prisma model calls are tested only in the narrow case described at the top; on four held-out Prisma repositories, none were.
- **Library versions.** Builder queries are compiled with Crashpad's bundled kysely and drizzle-orm. They're tested only when the project uses the same release line (the same major version, and the same minor for 0.x). When the project's version can't be found, the report says so next to each query.
- **Failures on synthetic data.** A migration that fails only on generated rows is reported as such. It shows the migration doesn't handle every state the schema allows, not that it fails on your data.
- **Timing and locks.** These come from a small, idle database and don't predict production downtime.
- **Not a full audit.** No query plans, performance, or production data. It can't promise to catch every bug.

## More

- [Support and coverage](docs/support.md)
- [Reference: commands, configuration, discovery, repairs, GitHub integration](docs/reference.md)
- [Cloud checks and the setup page](docs/cloud.md)
- [GitHub App permissions](docs/permissions.md)
- [Backtests](docs/backtests/README.md)
- [Architecture](docs/architecture.md)
- [Technical article draft](docs/articles/query-regressions-migration-linting-misses.md)
- [Validation record](docs/validation.md)
- [Reused components](docs/third-party.md)

MIT licensed.
