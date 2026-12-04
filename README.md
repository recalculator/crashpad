<p align="center">
  <img src="docs/brand/crashpad-logo.svg" alt="Crashpad" width="96">
</p>

# Crashpad

**Catch regressions. Verify repairs.** *(Beta)*

Crashpad tests database changes before they merge. It runs your application's queries against the database before and after a pull request's migrations, using generated data, and reports what breaks and what the migration did to the data. Repairs with Claude are optional.

> **Prisma model calls: narrow beta.** Crashpad runs some Prisma model calls (`findMany`, `update`, …) through Prisma's own engine, at the project's exact version (4.7 through 7.x, PostgreSQL only), and compares them before and after the migrations. Which clients, options, extensions and arguments are supported is listed in [Prisma model calls (beta)](docs/prisma-beta.md). In a release evaluation on six mechanically selected projects, three compared calls (153, 540 and 6). There, the sampled calls matched each project's own Prisma client, the unchanged and additive changes flagged nothing, and the targeted breaks that could be exercised were caught. The other three compared nothing (a since-fixed runner crash, a missing pgvector extension, MySQL migrations under a PostgreSQL schema), and the evaluation didn't meet its coverage criterion (C1: at least 3 of the 6 projects had to compare 25 or more calls; 2 did). Results use synthetic data and inputs. They don't show coverage of Prisma projects in general, or production safety.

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

## Get started

Crashpad can be used in two ways. They're independent: you can use either, or both.

### On GitHub pull requests (hosted setup)

Start here: **https://crashpad-ijgj.onrender.com/setup**

**You need:**
- a GitHub account that can install apps on the repositories you choose;
- GitHub Actions enabled on those repositories;
- a Node.js or TypeScript project with PostgreSQL migrations (SQL, Prisma or Drizzle).

No Claude account is needed for checks, and nothing is installed on your computer.

**Setup, once per repository:**
1. Open the setup page and **sign in with GitHub**.
2. **Install the [Crashpad Checks](https://github.com/apps/crashpad-checks) GitHub App** and choose the repositories it may check. Each permission it asks for is explained in [docs/permissions.md](docs/permissions.md).
3. **Choose repositories** on the setup page. Crashpad reads each default branch, without running anything, and shows what it can check, what it can't, and any blockers.
4. **Add the workflow.** Click **Open setup pull request**, or **Add the workflow file yourself**, which opens GitHub with the file filled in. Each repository needs this once. Merge it.
5. The first Crashpad run reports back, and the page shows the repository as **Ready for checks**, or **Ready for checks, partial coverage**.

From then on, every pull request gets one result check, **Crashpad — Compatibility checks**. It fails when a change breaks something Crashpad tested. Each broken query, migration effect, baseline failure and coverage gap is listed inside that check's report, not as a separate check.

**Checks you'll see on a pull request:**
- **Crashpad — Compatibility checks**: the result. Repositories set up before this name was introduced keep the name **Crashpad**, so branch rules that require it keep working.
- **Crashpad runner** (under the *Crashpad* workflow): the GitHub Actions job that runs the check. It passes when Crashpad could run and report. The verdict is the check above.
- **Crashpad repair**: only after someone presses **Repair with Claude**.

None of Crashpad's own development tests (its Node.js and PostgreSQL version matrix) run in your repository. GitHub may still show more than one row, because the runner job is a separate row.

**Every pull request is checked by default.** Crashpad doesn't guess from file names that a change is harmless: Markdown can be content or prompts your application reads, and files like CODEOWNERS are configuration. A repository admin can opt in to skipping documentation on the setup page, under **Advanced settings**, by listing the exact files and folders that are only documentation. A pull request that changes nothing outside those paths then completes as **neutral**: "No database-relevant changes; compatibility execution skipped." Nothing is built or run, and it isn't a compatibility result. The list is kept on the Crashpad service, so a pull request can't change it ([details](docs/cloud.md#documentation-only-pull-requests)).

**GitHub Actions usage.** Checks run on your repository's own GitHub Actions runners (`ubuntu-latest`, Node 22, a disposable PostgreSQL 16 container, at most 45 minutes per run). Actions minutes are billed by GitHub as for any workflow: free on public repositories, from your plan's minutes on private ones. Pull requests from forks aren't checked.

**The workflow's Crashpad version is pinned.** The setup pull request writes the service's deployed Crashpad commit into `.github/workflows/crashpad.yml`, and the run log prints it. Crashpad never changes that file for you, so a service update doesn't change your checks. To upgrade, follow [Updating the runner in a repository](docs/cloud.md#the-workflows-pinned-crashpad-version). In short, you put the commit from `https://crashpad-ijgj.onrender.com/healthz` in a pull request. That pull request's own check reports "Not checked: this pull request changes the Crashpad workflow", by design.

### Optional: repairs with Claude

When a check fails, **Repair with Claude** starts a Claude Code cloud task that you create in your own Claude account. Crashpad then verifies the proposed change independently, against the original expectations. Only after that verification passes does it open a draft fix pull request.

- **You need:** a Claude plan that includes Claude Code on the web (Pro, Max, Team or Enterprise), and Claude's GitHub access to the repositories. No API key is needed.
- **Setup:** steps 5 to 7 on the setup page. You create the task at claude.ai, connect its trigger to Crashpad, and test it once for each repository ([details](docs/cloud.md#setting-it-up-browser-only)).
- **Usage:** each repair, and each connection test, starts a session that uses your Claude subscription. It's limited by your plan's usage limits.
- **Automatic repair is off by default.** A repair starts only when someone with write access presses the button, unless you turn on automatic repair for a repository under **Advanced settings**. Each pull request also has a repair limit.

Locally, `crashpad repair` uses your installed Claude Code instead. See the [reference](docs/reference.md#repairs).

### On your computer (CLI)

**You need:**
- Node.js 22.18 or later, and Git;
- a PostgreSQL 13+ server where Crashpad may create and drop `crashpad_*` databases. Never point it at production.

Install the beta from npm. The package is `@ayaanc07/crashpad`, and the command is `crashpad`:

```sh
npm install -g @ayaanc07/crashpad@beta

cd /path/to/your/project
crashpad check --base main               # compares your branch with main
```

Or build it from source:

```sh
git clone https://github.com/recalculator/crashpad.git && cd crashpad
npm ci && npm pack                       # → ayaanc07-crashpad-0.6.0-beta.1.tgz
npm install -g ./ayaanc07-crashpad-0.6.0-beta.1.tgz
```

Measured once, on an Apple Silicon Mac with an empty npm cache: installing the archive took 10.3 s, and the example's first check took 2.8 s. Your times will differ ([details](docs/support.md#measured-installation-time)).

### Removing Crashpad, and reporting problems

- **Disconnect Claude:** on the setup page, open **Replace the token, see the instructions again, or disconnect**, then click **Disconnect**. The stored token is deleted. You can also delete the task or its trigger at claude.ai.
- **Uninstall the App:** on GitHub, go to **Settings → Applications → Installed GitHub Apps → Crashpad Checks → Configure → Uninstall**. Checks stop, and the service deletes its record of that installation. Delete `.github/workflows/crashpad.yml` from each repository too.
- **Report a problem:** open an issue at https://github.com/recalculator/crashpad/issues. Include the check's link or report. Never paste tokens or trigger URLs.

## Supported stacks and coverage

- **Projects:** Node.js and TypeScript with PostgreSQL.
- **PostgreSQL:** 13, 14, 15, 16, 17 and 18, tested in CI.
- **Migrations:** plain SQL directories, Prisma migrations, and Drizzle generated migrations. TypeScript or JavaScript migration frameworks (Knex, TypeORM, MikroORM, Payload) aren't supported.
- **Queries found and run:**
  - node-postgres (including wrapper functions);
  - postgres.js;
  - Prisma raw queries: `$queryRaw`, `$executeRaw` and their `Unsafe` forms;
  - Prisma model calls in the supported configurations ([details](docs/prisma-beta.md)), run through Prisma's own engine;
  - Drizzle and Kysely builder chains, including Prisma's `$kysely` extension. They're compiled with Crashpad's bundled kysely and drizzle-orm, and tested only when the project's lockfile or package.json names a compatible version;
  - `.sql` files.

  Clients are followed across modules, tsconfig aliases and workspace packages.
- **Found but not tested:**
  - Prisma model calls outside the supported configurations: Prisma before 4.7 or 8 and later, extensions whose scope is built at runtime, `$use` middleware, arguments only known at runtime that no direct caller fixes, `this.<field>` arguments, and projects past the 4,000-file discovery limit ([details](docs/prisma-beta.md#not-supported-shown-in-the-report-never-counted-as-passing));
  - builder chains whose library version differs from Crashpad's;
  - SQL built at runtime;
  - multi-step builders;
  - SQL text passed to an unrecognized `query()`.

  Other calls on a client Crashpad doesn't recognize aren't found at all, so they appear in no count. That includes Prisma model calls on a client from dependency injection or reached through another object's property; the report says so when a project depends on `@prisma/client` and no model call was recognized (but not when only some of its model calls are recognized).

  Each is listed with its file, line and reason, and never counted as passing.

**Partial coverage.** Every report has a Coverage table. Each area is marked **complete**, **partial**, **not configured** (or **optional, not set up** for API contracts, permissions and workflows), **unavailable**, or **not applicable**, and the table names what wasn't covered. The headline says "partial coverage" whenever something wasn't fully checked. Skipped and unsupported checks are listed with their reasons, and they're never counted as passing.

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

## Limitations

- **Synthetic evidence.** Results come from generated data and generated inputs. A passing query is evidence for those inputs, not for every production value. A failure on synthetic data can also be a false positive, when the data breaks a rule only your application enforces.
- **Static discovery.** Discovery can't follow arbitrary dynamic code. Prisma model calls are tested only in the supported configurations; measured coverage per project is in [Prisma model calls (beta)](docs/prisma-beta.md#measured-results).
- **Library versions.** Builder queries are compiled with Crashpad's bundled kysely and drizzle-orm. They're tested only when the project uses the same release line (the same major version, and the same minor for 0.x). When the project's version can't be found, the report says so next to each query.
- **Failures on synthetic data.** A migration that fails only on generated rows is reported as such. It shows the migration doesn't handle every state the schema allows, not that it fails on your data.
- **Timing and locks.** These come from a small, idle database and don't predict production downtime.
- **Not a full audit.** No query plans, performance, or production data. It can't promise to catch every bug.

## Crashpad's own CI (for contributors)

This repository's pull requests show many checks: Crashpad's development tests on Node.js 22 and 24, the database engine on PostgreSQL 13 to 18, and a self-test of the GitHub Action. They test Crashpad itself, and they never run in projects that install it.

**CI — Overall** gives one overall result for all of them. It waits for every CI job, runs even when one fails, and passes only if every job succeeded. A failed, cancelled or unexpectedly skipped job fails it. The individual jobs stay visible for debugging, so this is one result, not one row. The rule is in [`.github/scripts/ci-overall.mjs`](.github/scripts/ci-overall.mjs); a new CI job must be added to the aggregate's `needs`.

**Required checks.** `main` has no branch protection today, so nothing is required yet. To require CI safely:
1. Confirm **CI — Overall** has run on several pull requests and failed when a job failed.
2. Add **CI — Overall** to the required checks, alongside any existing ones.
3. Only then remove the individual job checks from the required list.

Never remove a requirement before its replacement has been verified on a real pull request.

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
