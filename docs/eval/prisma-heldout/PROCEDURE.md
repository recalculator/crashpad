# Held-out evaluation of Prisma model-call coverage: frozen procedure

This procedure, `scripts/eval/prisma-heldout.ts`, `scripts/eval/summarize.ts` and Crashpad's source are
committed **before** any held-out repository is run. Each report records the Crashpad commit it ran
with and whether its source had uncommitted changes (`crashpad.commit`, `crashpad.dirty`).

## Repositories

The four repositories and revisions in [`protocol.json`](protocol.json), pinned on 2026-11-30 in
[the plan](../../plans/prisma-model-coverage.md) before any implementation. Until this procedure ran,
nobody read their application code or ran Crashpad on them.

## Steps (per repository)

1. **Eligibility**: from the schema's datasource block and the migrations folder listing only. A
   Prisma schema with a PostgreSQL datasource and at least one `migrations/<name>/migration.sql`. With
   several schemas, the one with the most migrations. An ineligible repository is dropped and
   reported as dropped; it is not replaced.
2. **Static coverage** at the pinned revision: every Prisma model call site discovery finds in non-test
   source (the denominator), how many had their arguments reconstructed, and why the rest weren't.
3. **Controls**: the 5 most recent first-parent commits at or before the pinned revision that add a
   `migration.sql` to that folder, each against its first parent. Chosen by date, not content.
4. **Synthetic changes** on top of the pinned revision, built from the schema text:
   - the probe model is the one with the most reconstructed calls (ties: alphabetical);
   - *known-good*: a nullable column added to its table;
   - *breaking-rename*: its first plain scalar column (declaration order; not `@id`, not a foreign
     key, not a list) renamed;
   - *breaking-required*: a `NOT NULL` column without a default (existing rows filled first).
5. Every case runs through `scripts/backtest/run.ts`, the same code path as the backtests.
6. **Fidelity** (known-good case): a seeded sample of 30 executed calls (seed 20261130) is run again
   through a client generated with the project's own, unmodified Prisma Client generator block, and
   the SQL text is compared with Crashpad's. This checks Crashpad's schema preparation. It can't check
   argument reconstruction against the application at runtime, which would mean running the
   application.

## Scoring

From the SQL Prisma's engine sent at the baseline (`scripts/eval/summarize.ts`):

- *breaking-rename*: expected = compared calls whose baseline SQL names the renamed column; detected =
  regression or changed result. Flags outside the expected set are listed.
- *breaking-required*: expected = compared calls whose baseline SQL inserts into the probe table.
  Inserts that couldn't run at baseline are counted separately.
- *known-good* and controls: every regression or changed result is listed and then classified as
  one of:
  - a failure on synthetic data whose application validity is unknown;
  - a demonstrated failure on application-valid inputs, which needs evidence to back it;
  - a false positive.

## Rules

- **One shot.** The held-out set runs once with the frozen commit. Results are committed as they
  come out, failures included.
- **Every attempt is kept.** A rerun is allowed only for an infrastructure failure, such as a
  network error, a disk full or a killed process. It goes in a new folder (`--attempt 2`), with the
  reason recorded, and the first attempt stays.
- **No tuning on held-out failures.** If a later change to Crashpad is motivated by these results,
  these four repositories become development data, and any later claim needs a new held-out set,
  pinned in advance.
