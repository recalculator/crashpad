# Prisma model calls: development set v2

The four repositories pinned for held-out attempt 1 (`../prisma-heldout/`) have been examined, so they are now **development** repositories. These results were produced while building the next milestone (branch `feat/prisma-next`, draft PR #19) and are **not held-out evidence**. No new held-out set has been pinned.

Procedure: `scripts/eval/prisma-eval.ts` with `protocol.json`. Summaries: `scripts/eval/summarize2.ts`. Every case keeps its report and its log (`run.log`, home directory redacted).

## Attempts

| Attempt | Code | What | Outcome |
|---|---|---|---|
| 1 | working tree | all four | **Stopped on purpose** during the first case: cases load `src/` from the working tree, which was being edited (see `attempt-1/STOPPED.txt`). |
| 2 | `d42943d` (pinned worktree) | all four | formbricks can't run here; rallly hit a schema-folder bug (fixed in `3eedf21`); hoppscotch and umami ran. |
| 3 | `3eedf21` (pinned worktree) | rallly, hoppscotch, umami | All three ran end to end. Attempt 2 already records why formbricks can't. |

## Results (attempt 3; formbricks from attempt 2)

Stages are counted separately. A call site can produce several calls: argument variants and per-caller specializations, counted in the variants row.

| | formbricks | hoppscotch | rallly | umami |
|---|---|---|---|---|
| Prisma | 7.10.0 | 7.10.1 | 7.8.0 | 7.10.0 |
| Model call sites discovered (static) | 1,080 | 303 | 391 | 124 |
| Arguments reconstructed | 967 | 272 | 368 | 121 |
| Variants among the calls run (calls / sites) | — | 40 / 19 | 48 / 21 | 38 / 36 |
| Reached the runner (unchanged case) | 0 | 272 | 368 | 121 |
| Inputs couldn't be chosen | — | 11 | 30 | 12 |
| Ran on the baseline | 0 | 260 | 330 | 109 |
| Failed at baseline with synthetic inputs | — | 1 | 8 | 0 |
| **Compared on both databases** | **0** | **260** | **330** | **109** |
| Calls that used Crashpad-chosen inputs | — | 250 of 261 | 323 of 338 | 107 of 109 |

In held-out attempt 1, the same four repositories had **0** calls compared: all used Prisma 7, and discovery found no call sites in hoppscotch and umami.

### Synthetic cases

| Case | hoppscotch | rallly | umami |
|---|---|---|---|
| unchanged (identical tree) | 260 compared, all the same | 330, all the same | 109, all the same |
| additive (nullable column) | 260, all the same | 330, all the same | 109, all the same |
| breaking rename | 21 of 21 calls using `"TeamCollection"."title"` flagged, none outside | 14 of 14 using `"polls"."created_at"`, none outside | 9 of 9 using `"two_factor_auth"."secret"`, none outside |
| breaking required column | 1 of 1 inserts into TeamCollection flagged | 1 of 1 into polls | **nothing tested**: no insert into two_factor_auth ran |

The unchanged and additive cases flagged nothing in any repository.

### Controls (5 most recent migration-adding commits each)

| Repository | Clean | Flagged | Other |
|---|---|---|---|
| hoppscotch | 4789a0f, 654e18f, e63bfe3 | 1824990 (40 changed results), 803e463 (1 regression) | — |
| rallly | b43c6f2, e8c7cc0, fc7c0d7 | ddfc944 (5 regressions) | e444def: exit 2, migration-history rule ("Migration history was rewritten") |
| umami | 1e7eafa, 4a01463, ba2aa48, ec0ff50 | af1b6c6 (3 regressions) | — |

## Unexpected findings, classified

Final adjudication, with direct database checks and the four classes: [ADJUDICATION.md](ADJUDICATION.md). The table below is the first pass.

Every flag was investigated from the captured SQL, errors and migration text.

| Case | Finding | Class | Evidence |
|---|---|---|---|
| hoppscotch 803e463 | `publishedDocs.create()` → P2011 | **Real, deploy-window** | The migration makes `PublishedDocs.slug` NOT NULL; the old code doesn't set it. |
| hoppscotch 1824990 | 17 results whose `orderIndex` changed (2147483646 → 1, -3 → 1), and 15 stored-row differences with equal row counts | **Real effect of the migration, depends on synthetic data** | The first migration recomputes `orderIndex` with `ROW_NUMBER()`. The generated data had boundary values, so the renumbering is visible in results and in stored rows. |
| hoppscotch 1824990 | 1 stored-row difference with fewer rows ("3 before, 1 after") | **Real effect of the migration** | The second migration changes foreign keys to cascade deletes, so a delete now removes dependent rows. |
| hoppscotch 1824990 | 7 counts that changed ("count was 1, now 0", "1, now 2") | **Intended migration effect** (traced: see ADJUDICATION.md) | Filters on `orderIndex` values the renumbering removed; confirmed by direct SQL on both databases. |
| rallly ddfc944 | 5 calls → P2022, `subscriptions.api_poll_limit` doesn't exist | **Real, deploy-window** | The migration drops `api_poll_limit` and `api_poll_retained_limit`; the old code selects and writes them. |
| umami af1b6c6 | 3 calls → P2022, `website.replay_enabled` doesn't exist | **Real, deploy-window** | The migration renames `replay_enabled` to `recorder_enabled`. |

No false positives were found in these runs. That's a small set from four development repositories; it isn't a false-positive rate.

## Unsuccessful runs and failures

- **formbricks: no call ran.** Baseline setup fails on `CREATE EXTENSION vector` (`0A000: extension "vector" is not available`), because pgvector isn't installed in the local PostgreSQL. Installing it, or using a pgvector-enabled database, would mean provisioning infrastructure, which this work excluded. The report states the cause.
- formbricks also needed **explicit configuration**. Its `prisma.config.ts` points to a migrations folder generated at deploy time. Crashpad was pointed at the committed `packages/database/migration`, which interleaves SQL with TypeScript data migrations. Crashpad runs the SQL ones and reports 42 or more TypeScript migration folders as not run.
- **rallly, attempt 2:** every call failed with "the schema has no model…". Crashpad didn't read schema subfolders (`prisma/models/*.prisma`). Fixed in `3eedf21`, with a unit test.
- Summarizer errors found while reading results, now fixed:
  - only some runner-side reasons counted as "reached runner";
  - the rename and insert expectations matched any SQL mentioning the name, not the table-qualified column or insert target.

  The case reports were never changed.

## Synthetic-input assumptions (read before trusting a "same")

- Nearly every call ran with values Crashpad chose: sampled from generated data, generated, or fixed defaults for take/skip/sort. Each finding lists them. A call that behaves the same is evidence for those inputs only.
- Related equality fields in one filter now come from one row (correlated sampling). Fields in different filter levels or different relations are still sampled separately.
- **Variants** are queries the application can send: each combination of a runtime choice, and each direct caller's arguments. They don't show how often each is sent.
- **Per-caller specialization** binds a helper's parameters to each direct caller's arguments, for at most 5 callers. Locals the helper derives from its parameters aren't re-derived, so they stay runtime values.
- Clients injected by dependency injection are assumed to be constructed by the injector from the class Crashpad read. Custom providers aren't followed.
- A driver adapter's `schema` option that comes from runtime configuration is treated like the database URL: a deployment setting replaced by Crashpad's test database.
- `@prisma/extension-read-replicas` is accepted. Replication lag isn't modeled.

## Remaining blockers

1. Databases that need extensions not installed locally, such as pgvector for formbricks.
2. Migrations a project generates at deploy time, or interleaves with TypeScript data migrations (formbricks).
3. Arguments that use `this.<field>` (28 hoppscotch calls), spreads of helper results (`buildBaseWhere(…)`), and whole runtime `data`/`where` objects that no direct caller fixes.
4. Fidelity can't be checked for projects on the `prisma-client` generator, which emits TypeScript Crashpad doesn't load. That's all three runnable repositories.
5. Unexplained failures still open: the Node 22 failure (run 46403469549) and the PostgreSQL 15 one-sided write (run 46562738363).
