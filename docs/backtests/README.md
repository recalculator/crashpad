# Historical backtests

Each case pins a real public repository at two commits: the baseline, and a change made by the project's own developers. It runs Crashpad's database area on them:
- the discovered configuration and discovered queries;
- generated data in a cloned database;
- differential execution and observed migration effects.

The raw report is saved next to each case. Nothing here is a synthetic mutation, and no case has a hidden per-case scenario: every run uses only what Crashpad discovers, plus the project directory to discover in.

**What the harness doesn't run:** the project's own build and test commands, application startup, and API, permission and workflow checks. Those need the project's dependencies installed. These backtests are about database changes.

## How outcomes are classified

A failure is described by the evidence behind it, never promoted to more than that:

- **Failure on synthetic data, application validity unknown.** The migration fails on Crashpad's generated rows and applies to a database with no rows. The rows satisfy the schema; whether the application can produce them isn't known. This shows the migration doesn't handle every state the schema allows. It doesn't show that it fails on real data.
- **Demonstrated on application data.** Independent evidence shows the same failure on real data: user reports, an upstream issue or a fix. Crashpad can't establish this by itself. A synthetic-data failure that matches such reports is still described as both: what Crashpad showed, and what the reports show.
- **True negative / passed.** No failure, with the compared-query counts shown. A pass is evidence for the generated data and inputs only.
- **Inconclusive.** Crashpad couldn't decide, for example because of a history rule.

Neither kind of failure is taken to prove the other.

## Results

All five reports were regenerated from Crashpad commit `e819959`, with a clean tree. Each `report.json` records that commit.

| Case | Kind | Commits (baseline → change) | Outcome | Classification |
|---|---|---|---|---|
| [documenso-1880-add-organisations](documenso-1880-add-organisations/) | Known bug ([#1880](https://github.com/documenso/documenso/issues/1880)) | `0b37f19` → `e6dc237` (PR #1820) | Exit 1. Migration `20250522054050_add_organisations` fails with `null value in column "organisationId" of relation "OrganisationGroup" violates not-null constraint`, the error users reported. It applies to a database with no rows. | **Tuned reproduction of a known issue.** Crashpad shows a failure on synthetic data; the users' reports show it on real data. See the caveat below. |
| [documenso-control-1797-sign-out-sessions](documenso-control-1797-sign-out-sessions/) | Control | `e3ce7f9` → `400d2a2` | Exit 0. Migration applied; 3 of 3 compared queries behave the same (693 of 696 found weren't tested) | Passed |
| [documenso-control-2040-recipient-email-optional](documenso-control-2040-recipient-email-optional/) | Control | `ed4dfc9` → `3c646d9` | Exit 0. Migration applied; 3 of 3 compared queries behave the same (756 of 759 found weren't tested) | Passed |
| [documenso-control-1895-email-domains](documenso-control-1895-email-domains/) | Control | `07119f0` → `3409aae` | Exit 2: the new migration sorts before an existing migration, so deployed databases apply it out of order. The migration itself applied; 3 of 3 compared queries behave the same. | Inconclusive (history rule) |
| [documenso-control-2025-envelopes](documenso-control-2025-envelopes/) | Control | `7b17156` → `7f09ba7` | Exit 1. Migration `add_envelopes` fails with `could not create unique index "EnvelopeItem_documentDataId_key"`. It applies to a database with no rows. | **Failure on synthetic data, application validity unknown.** Not demonstrated on application data (see below). |

**Tallies:**
- **Known issue reproduced (tuned):** 1.
- **Failures on synthetic data of unknown validity:** 1 (envelopes).
- **False positives during the #1880 investigation:** 2. They were fixed in the generator, and both runs are kept.
- **Inconclusive:** 1.
- **Passed:** 2.

An earlier version of this page counted 10 and 11 "same" queries on the passing controls. Those counts included 6 to 8 Kysely chains compiled with kysely 0.29. Documenso resolves kysely 0.26.3, and SQL compiled with a different 0.x line isn't trusted to be the application's, so those chains are now listed as not tested.

## Query coverage

Coverage at each case's **baseline** revision, from [`scripts/backtest/coverage.ts`](../../scripts/backtest/coverage.ts). It reads the pinned commits only and runs no database or project code.

| Case (baseline) | Found | Tested (resolved to SQL) | Prisma model calls, not tested | Kysely chains, incompatible version | Other not tested |
|---|---|---|---|---|---|
| documenso-1880-add-organisations (`0b37f19`) | 704 | 2 (`$queryRaw`) | 696 | 6 | 0 |
| documenso-control-1797-sign-out-sessions (`e3ce7f9`) | 693 | 3 (`$queryRaw`) | 683 | 7 | 0 |
| documenso-control-1895-email-domains (`07119f0`) | 696 | 3 (`$queryRaw`) | 685 | 8 | 0 |
| documenso-control-2025-envelopes (`7b17156`) | 766 | 3 (`$queryRaw`) | 755 | 8 | 0 |
| documenso-control-2040-recipient-email-optional (`ed4dfc9`) | 755 | 3 (`$queryRaw`) | 744 | 8 | 0 |

On Documenso, then, Crashpad tests well under 1% of query sites. What it does check is whether the migrations apply to generated data and what they do to it. Prisma's query engine writes the SQL for model calls at runtime, and Crashpad doesn't reconstruct it. Improving this is the [proposed next milestone](../plans/prisma-model-coverage.md), to be measured on held-out repositories rather than on these.

## The #1880 case in detail

**Bug.** Upgrading self-hosted Documenso from 1.11 to 1.12 failed in migration `20250522054050_add_organisations` with a NOT NULL violation on `OrganisationGroup.organisationId`. Several users reported it in [#1880](https://github.com/documenso/documenso/issues/1880). A Documenso contributor diagnosed it in the thread: teams without a subscription aren't handled by the migration.

**Introducing change.** [`e6dc237`](https://github.com/documenso/documenso/commit/e6dc237ad26eac13451d735fa73c82c9da9a948b), "feat: add organisations (#1820)". It's the only commit that touches that migration file.

**No upstream fix.** Upstream never changed the migration; the issue was closed without a code fix. A downstream fork, ArcSite, added pre-upgrade SQL that gives such teams a placeholder subscription ([commit](https://github.com/documenso/documenso/commit/f14831a30b45cdd00964d08580b5133c8afffa07) as referenced from the issue). With no fixed upstream commit to rerun, the cause was checked with the workaround from the issue instead.

**Crashpad's result.** Exit 1, with that error, on the generated baseline data. On a database with no rows the migration applies, so Crashpad reports it as a failure only with synthetic data, of unknown application validity. [`verify-workaround.ts`](documenso-1880-add-organisations/verify-workaround.ts) checked that it's the same cause, with these [results](documenso-1880-add-organisations/verify-workaround.json):
- Crashpad's generated baseline had 4 teams, and all 4 had no subscription.
- After applying the workaround SQL posted in #1880 to a copy of that baseline, both candidate migrations applied without error.

That a team without a subscription occurs in real installations comes from the users' reports, not from Crashpad.

**Caveat: tuned, not blind.** Three general generator changes were made while investigating this case, after two runs failed differently:

1. [Run 1](documenso-1880-add-organisations/run1-false-positive.json) failed on a duplicate `Team.url`. The migration creates personal teams from user URLs, and Crashpad had generated the same text for a user's URL and a team's URL. The application rejects that combination (`create-team.ts`, `update-public-profile.ts`), so this was a **false positive**. Change: generated text includes the table name, so unrelated tables don't share values.
2. In the same run, generation failed for `Subscription` and `Recipient`, because "exactly one of these two columns" CHECK constraints rejected every generated row. Change: when a CHECK constraint rejects a row, retry with each nullable column it mentions set to NULL.
3. [Run 2](documenso-1880-add-organisations/run2-false-positive.json) failed on `ApiToken.teamId`. Crashpad had generated tokens with no owner at all, which the application never creates: another **false positive**. Change: a row keeps one of several optional references.

All three changes are general and apply to every project. The four controls ran only with the final generator, and no change was made in response to them.

## The other cases

**Envelopes (#2025): what the generated rows did, and what the application does.**
- **The migration.** It builds one `EnvelopeItem` per `Document` and per `Template`, with a unique `documentDataId`.
- **The schema.** `Document.documentDataId` and `Template.templateDocumentDataId` are each unique within their own table, but nothing stops a document and a template from referencing the same `DocumentData` row. Crashpad's generated rows did exactly that, because it's schema-valid. The unique index then fails.
- **The application, at the baseline commit `7b17156`.** Every first-party code path that links a document or template to `DocumentData` creates a new row:
  - creating a document from a template copies the data (`create-document-from-template.ts`, `create-document-from-direct-template.ts`, `create-document-from-template-legacy.ts`);
  - so do duplicating a document or template (`duplicate-document-by-id.ts`, `duplicate-template.ts`) and uploading through the app with PDF normalisation (`document-router/create-document.ts` passes `normalizePdf: true`).
- **But the invariant isn't enforced.** `createTemplate` and the embedding API's document creation accept a caller-supplied `documentDataId` without checking whether another document or template already uses it. An API client that reused one upload for both would produce this state.
- **No user reports** of this failure turned up for a migration released to self-hosters in October 2025. GitHub search isn't exhaustive.

So this is a failure on synthetic data whose application validity is unknown. The state isn't produced by first-party flows, isn't forbidden by the server, and isn't demonstrated in real data. Earlier versions of this page called it a "probable false positive". That overstated what's known in one direction, just as calling it a bug would in the other.

**Regression test.** [`test/integration/migration-failure-evidence.test.ts`](../../test/integration/migration-failure-evidence.test.ts) builds the same shape without anything Documenso-specific: two tables that may reference the same parent row, and a migration that merges them under a unique key. It checks that the report labels the failure as occurring only with synthetic data, of unknown application validity. A second test checks that a migration that fails without data is labelled as not depending on data.

**Email domains (#1895).** The migration is timestamped `20250710050651`, before `20250714060452`, which already existed at the baseline. Crashpad reports out-of-order migrations as blocking. Prisma applies pending migrations either way, so this is a strict rule rather than a bug in the change.

## Projects investigated but not run

| Project | Why not |
|---|---|
| Twenty (`twentyhq/twenty`) | Schema changes are TypeScript upgrade commands and legacy TypeORM migrations, with per-workspace schemas created at runtime. Crashpad doesn't execute TypeScript migrations. Unsupported. |
| Medusa (`medusajs/medusa`) | MikroORM migrations in TypeScript (`packages/modules/*/src/migrations/Migration*.ts`). Unsupported. |
| Payload (`payloadcms/payload`) | Migrations are generated per project as TypeScript files with JSON snapshots; schemas are built at runtime by the Postgres adapter. Unsupported. |
| Cal.com (now `calcom/cal.diy`) | Candidates from its issue tracker: [#19998](https://github.com/calcom/cal.diy/issues/19998) (a missing column at runtime) comes from a Prisma model query, which Crashpad doesn't test, so it's rejected as out of scope. [#3895](https://github.com/calcom/cal.diy/issues/3895) and [#5981](https://github.com/calcom/cal.diy/issues/5981) were reported on PostgreSQL 11, older than anything Crashpad supports, and #3895's root cause isn't established in the thread. Not attempted. The repository is about 1.1 GB. |

## Reproducing

You need Node.js 22.18+, Git, network access to GitHub, and a PostgreSQL server (these runs used PostgreSQL 16.14).

```sh
# One case: fetches the two pinned commits (shallow) into ~/.cache/crashpad-backtests
node --experimental-strip-types scripts/backtest/run.ts docs/backtests/documenso-1880-add-organisations/case.json

# The #1880 cause check
node --experimental-strip-types docs/backtests/documenso-1880-add-organisations/verify-workaround.ts

# Baseline query coverage for every case (after the cases have been fetched)
node --experimental-strip-types scripts/backtest/coverage.ts docs/backtests/*/case.json
```

Each `report.json` records Crashpad's commit, and whether its source tree had uncommitted changes, plus the PostgreSQL version, the run time, the discovered configuration and the full engine report.
