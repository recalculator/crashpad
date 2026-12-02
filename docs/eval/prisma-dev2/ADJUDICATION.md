# Adjudication of unexpected findings (development repositories)

Every finding the development runs flagged outside the expected synthetic outcomes. Each one is classified as one of:
- an **observed change** (Crashpad saw a difference, not otherwise explained);
- an **intended migration effect** (a change the migration is written to make);
- a **deploy-window compatibility failure** (code from before the migration fails against the migrated database);
- an **independently confirmed bug** (a defect in the application, confirmed outside Crashpad).

Unresolved findings are labeled as such and never counted as confirmed.

Sources: `results/attempt-3` (hoppscotch, rallly, umami) and `../prisma-dev/results/attempt-1` (Documenso). The direct database checks below used a verification rerun of hoppscotch control 1824990, made at `63478c0` with databases kept (not an evaluation attempt). That rerun reproduced the same 40 findings, 229 same, before the databases were inspected and dropped.

| Repository, case | Findings | Class | How it was established |
|---|---|---|---|
| hoppscotch, control 1824990 | 7 changed counts (`count was 1, now 0`, ×6; `1, now 2`, ×1) | **Intended migration effect** | Direct SQL on both databases. Under each sampled parent, `orderIndex` was `-3, 2147483646` at baseline and `1, 1` after the migration's `ROW_NUMBER()` renumbering. Each call's filter on the sampled values (`= 2147483646`, `BETWEEN -3 AND -3`, `> -3`) matches 1 row before and 0 (or 2) after, exactly as reported. |
| hoppscotch, control 1824990 | 1 stored-row difference ("3 before, 1 after"): `teamCollection.delete()` | **Intended migration effect** | Direct SQL. The parent foreign key is `ON DELETE SET NULL` at baseline and `ON DELETE CASCADE` after the migration. Deleting `teamcollecti id 1` leaves 3 of 4 rows before and 1 of 4 after. |
| hoppscotch, control 1824990 | 17 changed results (`orderIndex` 2147483646 → 1, -3 → 1) and 15 stored-row differences with equal row counts | **Intended migration effect** | The migration text: its only data change is `UPDATE … SET "orderIndex"` (per `userUid`/`teamID` and `parentID`); its other change is the foreign keys above. The reported value changes are those renumberings. |
| hoppscotch, control 803e463 | `publishedDocs.create()` → P2011 | **Deploy-window compatibility failure** | The migration adds `PublishedDocs.slug` and sets it NOT NULL with no default. The baseline client's INSERT (in the finding) has no `slug`. |
| rallly, control ddfc944 | 5 calls → P2022, `subscriptions.api_poll_limit` doesn't exist | **Deploy-window compatibility failure** | The migration drops `api_poll_limit` and `api_poll_retained_limit`. The baseline client's SQL (in each finding) selects or writes them. |
| umami, control af1b6c6 | 3 calls → P2022, `website.replay_enabled` doesn't exist | **Deploy-window compatibility failure** | The migration renames `replay_enabled` to `recorder_enabled`. The baseline client's SQL selects it. |
| Documenso, control 3409aae (`../prisma-dev`) | `organisationGlobalSettings.create()` → P2011 | **Deploy-window compatibility failure** | The migration adds `emailDocumentSettings JSONB NOT NULL` with no default; the baseline client doesn't set it. |

**Independently confirmed bugs: none.** Nothing here shows a defect in an application. The deploy-window failures matter only if a migration is deployed before the code that goes with it.

**Unresolved: none among these findings.** Unresolved elsewhere, and not counted: the PostgreSQL 15 one-sided write in CI (run 46562738363) and the earlier Node 22 failure (run 46403469549).

## What the synthetic data contributed

The hoppscotch 1824990 effects are visible because of the generated data:
- boundary `orderIndex` values (2147483646 and -3);
- two children of one parent that belong to different teams.

The second is why both renumbered siblings get 1: the migration numbers rows per `(teamID, parentID)`. The application probably never allows that state. The effects are real for this data; how much of them a production database would show isn't known.
