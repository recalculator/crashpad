<p align="center">
  <img src="docs/brand/crashpad-logo.svg" alt="Crashpad" width="96">
</p>

# Crashpad

**Catch regressions. Verify repairs.** *(Beta)*

Crashpad tests database changes before they merge. It runs your application's queries against the database before and after a pull request's migrations, using generated data, and reports what breaks and what the migration did to the data. Repairs with Claude are optional.

## A real finding

This is from an actual run on [`examples/rename-column`](examples/rename-column). The migration renames `customers.full_name` and adds a column; the application code isn't changed. Recorded with [`record.sh`](examples/rename-column/record.sh); the full report is [here](examples/rename-column/recorded-report.md).

```
❌ Crashpad: 1 of 3 check(s) broke (exit 1)

Database compatibility · database:query:pg:src/orders.js:4:3 · ❌ regression
Works on the baseline schema, fails after the migration:
undefined_column (42703): column c.full_name does not exist

  SELECT o.id, o.total_cents, c.full_name
    FROM orders o JOIN customers c ON c.id = o.customer_id
   WHERE c.id = $1 ORDER BY o.placed_at DESC
  $1 = "1" (sampled-from-data: customers.id)

Application queries: 2 found, 2 tested on both databases, 1 same, 1 different
Migration effects (observed in the disposable database):
  - column public.customers.full_name (text) removed: 3 non-null value(s) lost
  - locks observed: AccessExclusiveLock on public.customers, public.orders
Statement warnings (from the SQL, not observed):
  - 002_split_name.sql:2: renames column full_name to display_name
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
  - Prisma `$queryRaw`/`$executeRaw` and `$kysely`;
  - Drizzle and Kysely builder chains, compiled with the real libraries;
  - `.sql` files.

  Clients are followed across modules, tsconfig aliases and workspace packages.
- **Found but not tested:** Prisma model calls (`findMany`, …), SQL built at runtime, multi-step builders and unrecognized clients. Each is listed with its file, line and reason, and never counted as passing.

The full matrix, with limits and edge cases, is in [docs/support.md](docs/support.md), also served by the setup service at `/support`.

## Backtests on real projects

[docs/backtests](docs/backtests/README.md) records runs on pinned commits of real public repositories, including the failures. To date:

- **One confirmed reproduction, with a caveat.** Documenso's `add_organisations` migration fails on data with teams that have no subscription. That failure was reported by users in [documenso#1880](https://github.com/documenso/documenso/issues/1880). Crashpad reproduces the exact error from its generated data, and the workaround posted in that issue makes the migration pass on the same data. The caveat: the generator was changed three times while investigating this case, after two false positives, which are kept in the record.
- **Four untuned controls:** two true negatives, one probable false positive (synthetic rows that break an application-level rule), and one inconclusive history finding.
- **Unsupported or not attempted:**
  - Twenty, Medusa and Payload use TypeScript migrations.
  - Cal.com's candidate bugs were outside the supported scope or tied to PostgreSQL 11.

## Optional: repairs with Claude

When a check fails, **Repair with Claude** starts your own Claude Code cloud task, which uses your subscription; no API key is needed. Crashpad verifies the proposed change independently, against the original expectations. Only after that verification passes does it open a draft fix pull request. Repairs are off unless you connect a task, and automatic repair is opt-in per repository. Locally, `crashpad repair` uses your installed Claude Code. See [docs/cloud.md](docs/cloud.md) and the [reference](docs/reference.md#repairs).

## Limitations

- **Synthetic evidence.** Results come from generated data and generated inputs. A passing query is evidence for those inputs, not for every production value. A failure on synthetic data can also be a false positive, when the data breaks a rule only your application enforces.
- **Static discovery.** Discovery can't follow arbitrary dynamic code. Most Prisma projects are mostly model calls, which aren't tested: in Documenso, 8 of about 700 queries could be resolved.
- **Library versions.** Builder queries are compiled with Crashpad's bundled kysely and drizzle-orm versions.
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
