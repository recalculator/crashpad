# Historical backtests

Each case pins a real public repository at two commits: the baseline, and a change made by the project's own developers. It runs Crashpad's database area on them:
- the discovered configuration and discovered queries;
- generated data in a cloned database;
- differential execution and observed migration effects.

The raw report is saved next to each case. Nothing here is a synthetic mutation, and no case has a hidden per-case scenario: every run uses only what Crashpad discovers, plus the project directory to discover in.

**What the harness doesn't run:** the project's own build and test commands, application startup, and API, permission and workflow checks. Those need the project's dependencies installed. These backtests are about database changes.

## Results

| Case | Kind | Commits (baseline → change) | Outcome | Classification |
|---|---|---|---|---|
| [documenso-1880-add-organisations](documenso-1880-add-organisations/) | Known bug ([#1880](https://github.com/documenso/documenso/issues/1880)) | `0b37f19` → `e6dc237` (PR #1820) | Migration `20250522054050_add_organisations` fails: `null value in column "organisationId" of relation "OrganisationGroup" violates not-null constraint`, the error users reported | **Reproduced, with a caveat** (see below) |
| [documenso-control-1797-sign-out-sessions](documenso-control-1797-sign-out-sessions/) | Control | `e3ce7f9` → `400d2a2` | Migration applied; 10 of 10 resolved queries behave the same | True negative |
| [documenso-control-2040-recipient-email-optional](documenso-control-2040-recipient-email-optional/) | Control | `ed4dfc9` → `3c646d9` | Migration applied; 11 of 11 resolved queries behave the same | True negative |
| [documenso-control-1895-email-domains](documenso-control-1895-email-domains/) | Control | `07119f0` → `3409aae` | Exit 2: the new migration sorts before an existing migration, so deployed databases apply it out of order. The migration itself applied. | Inconclusive (history rule) |
| [documenso-control-2025-envelopes](documenso-control-2025-envelopes/) | Control | `7b17156` → `7f09ba7` | Migration `add_envelopes` fails: `could not create unique index "EnvelopeItem_documentDataId_key"` | Probable false positive (synthetic data) |

**Confirmed catches:** 1, with the caveat below. **False positives:** 2 during the #1880 investigation (fixed in the generator, runs kept), plus 1 probable, in the envelopes control. **Inconclusive:** 1. **True negatives:** 2.

Query coverage on Documenso is low. At the #1880 baseline, Crashpad resolved 8 queries (6 Kysely chains through `prisma.$kysely`, 2 `$queryRaw`) and reported 696 Prisma model calls as untested. Prisma's query engine writes that SQL at runtime.

## The #1880 case in detail

**Bug.** Upgrading self-hosted Documenso from 1.11 to 1.12 failed in migration `20250522054050_add_organisations` with a NOT NULL violation on `OrganisationGroup.organisationId`. Several users reported it in [#1880](https://github.com/documenso/documenso/issues/1880). A Documenso contributor diagnosed it in the thread: teams without a subscription aren't handled by the migration.

**Introducing change.** [`e6dc237`](https://github.com/documenso/documenso/commit/e6dc237ad26eac13451d735fa73c82c9da9a948b), "feat: add organisations (#1820)". It's the only commit that touches that migration file.

**Fix.** Upstream never changed the migration; the issue was closed without a code fix. A downstream fork, ArcSite, added pre-upgrade SQL that gives such teams a placeholder subscription ([commit](https://github.com/documenso/documenso/commit/f14831a30b45cdd00964d08580b5133c8afffa07) as referenced from the issue). There's no fixed upstream commit to rerun, so the fix check was done with the workaround from the issue instead.

**Crashpad's result.** Exit 1, with that error, on the generated baseline data. [`verify-workaround.ts`](documenso-1880-add-organisations/verify-workaround.ts) checked that it's the same cause, with these [results](documenso-1880-add-organisations/verify-workaround.json):
- Crashpad's generated baseline had 4 teams, and all 4 had no subscription.
- After applying the workaround SQL posted in #1880 to a copy of that baseline, both candidate migrations applied without error.

**Caveat.** This isn't a blind detection. Three general generator changes were made while investigating this case, after two runs failed differently:

1. [Run 1](documenso-1880-add-organisations/run1-false-positive.json) failed on a duplicate `Team.url`. The migration creates personal teams from user URLs, and Crashpad had generated the same text for a user's URL and a team's URL. The application rejects that combination (`create-team.ts`, `update-public-profile.ts`), so this was a **false positive**. Change: generated text includes the table name, so unrelated tables don't share values.
2. In the same run, generation failed for `Subscription` and `Recipient`, because "exactly one of these two columns" CHECK constraints rejected every generated row. Change: when a CHECK constraint rejects a row, retry with each nullable column it mentions set to NULL.
3. [Run 2](documenso-1880-add-organisations/run2-false-positive.json) failed on `ApiToken.teamId`. Crashpad had generated tokens with no owner at all, which the application never creates: another **false positive**. Change: a row keeps one of several optional references.

All three changes are general and apply to every project. The four controls ran only with the final generator, after these changes.

## The other cases

- **Envelopes (#2025).** The migration builds `EnvelopeItem` rows from both documents and templates, with a unique `documentDataId`. Crashpad's generated `Document` and `Template` rows referenced the same `DocumentData` rows. The schema allows that, but the application creates a separate `DocumentData` row per document or template, as far as we found. No user reports of this failure turned up for a migration released to self-hosters in October 2025. So it's classified as a probable false positive: synthetic data breaking a rule the application keeps and the schema doesn't. (GitHub search isn't exhaustive.)
- **Email domains (#1895).** The migration is timestamped `20250710050651`, before `20250714060452`, which already existed at the baseline. Crashpad reports out-of-order migrations as blocking. Prisma applies pending migrations either way, so this is a strict rule rather than a bug in the change.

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
```

Each `report.json` records Crashpad's commit, and whether its source tree had uncommitted changes, plus the PostgreSQL version, the run time, the discovered configuration and the full engine report.
