# C4: the evaluator's three misclassifications

**The release evaluation did not pass.** `results/acceptance.json`, the predeclared script's output, is unchanged: C1 and C4 fail. This note explains the C4 result, and only C4. C1 (coverage, 2 of 6 targets) is a real failure and stands.

## What the check counted

In crawlseo's breaking-rename case (`"Site"."userId"` renamed), the predeclared check reported "52 of 52 affected calls flagged, 3 outside". Its matcher recognized a use of the column only in the form `"<schema>"."Site"."userId"`. Each of the three "outside" calls does use the column, in a form it didn't recognize:

| Call | SQL (as captured) | How it uses `Site.userId` |
|---|---|---|
| `app/api/sites/route.ts:111`, `site.create()` | `INSERT INTO "public"."Site" ("id","userId","domain",…) VALUES (…)` | unqualified INSERT column list |
| `app/api/user/api-keys/route.ts:123`, `bingSearchWeekly.deleteMany()` | `DELETE FROM "public"."BingSearchWeekly" WHERE EXISTS(SELECT "t0"."id" FROM "public"."Site" AS "t0" WHERE ("t0"."userId" = $1 …))` | subquery alias `"t0"` for `Site` |
| `app/api/user/api-keys/route.ts:124`, `bingDaily.deleteMany()` | `DELETE FROM "public"."BingDaily" WHERE EXISTS(SELECT "t0"."id" FROM "public"."Site" AS "t0" WHERE ("t0"."userId" = $1 …))` | subquery alias `"t0"` for `Site` |

All three failed after the rename with P2022 (`userId` / `t0.userId` doesn't exist): correct detections.

## Missed detections checked

In each tested rename, every call left unflagged whose SQL mentions the column's name was listed:
- crawlseo's 19 all use another table's `userId` (`Alert`, `ApiKey`, `UserSettings`, `AccessKey`);
- velobase's one `users.email` call didn't run at baseline;
- prod-forge has none.

No affected call that ran went unflagged.

## The corrected matcher (post-hoc)

`scripts/eval/sql-match.ts` recognizes:
- qualified references;
- aliases;
- unqualified INSERT column lists;
- UPDATE assignments.

Regression tests (`test/unit/eval-sql-match.test.ts`) use these three statements as positive cases, plus negative cases: another table's `userId`, a similarly named column, an alias of another table.

`node scripts/eval/acceptance.ts … --matcher v2` writes `results/acceptance-matcher-v2.json`, labeled post-hoc. There, C4 passes: 55/55, 77/77 and 4/4 renames, and 5/5, 7/7 and 1/1 inserts, none outside. **C1 still fails, so the overall result is unchanged: not passed.**
