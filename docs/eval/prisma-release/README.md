# Release evaluation: results and decision

- **Implementation:** frozen as of `ea2f70d`.
- **Evaluation commit:** `c3f5151`. Its `src/` is identical to the freeze.
- **Procedure and criteria:** `PROCEDURE.md`, committed in `522ecdb` before selection.
- **Selection:** `selected.json`: 48 candidates, 6 eligible.
- **Run:** one attempt, kept awake. No timeouts, no case left unrun for budget, no infrastructure reruns. Cases with no target were marked untested (`UNTESTED.txt`) and not run, as predeclared.
- **Acceptance:** `results/acceptance.json` is the predeclared script's output, unmodified.

## Funnel per target (unchanged case)

| Target | Prisma | Discovered | Reconstructed | Inputs not choosable | Ran on baseline | Failed at baseline | **Compared** | Fidelity (own client) | Outcome |
|---|---|---|---|---|---|---|---|---|---|
| crawlseo/crawlseo | 6.19.3 | 166 | 160 | 7 | 153 | 0 | **153** | 40/40 | runs |
| velobase/velobase-harness | 6.19.0 | 619 | 583 | 33 | 540 | 10 | **540** | 40/40 | runs |
| prod-forge/backend | 7.10.1 | 11 | 10 | 3 | 6 | 1 | **6** | 6/6 | runs; the project has only 11 call sites |
| premieroctet/next-admin | 6.12.0 | 20 | 20 | 20 | 0 | — | **0** | — | **Crashpad defect**: the Prisma runner crashed (below) |
| pdovhomilja/nextcrm-app | 7.10.1 | 23 | 23 | — | 0 | — | **0** | — | Baseline setup failed: the migrations need the `vector` extension (pgvector), which the local PostgreSQL lacks. A known limitation. |
| aulianza/aulianza.id | 4.16.2 | 0 | — | — | 0 | — | **0** | — | Baseline setup failed: the project's committed migrations are MySQL (backticks, `AUTO_INCREMENT`), while its schema declares PostgreSQL. The metadata check couldn't see this. |

## Cases

| Target | unchanged | additive | breaking-rename | breaking-required |
|---|---|---|---|---|
| crawlseo | 153, all the same | 153, all the same | `Site.userId`: 55 of 55 affected calls flagged (52 by the check, plus 3 adjudicated below); none outside | `CrawlIssue`: 5 of 5 inserts flagged |
| velobase | 540, all the same | 540, all the same | `users.email`: 77 of 77; none outside | `interactions`: 7 of 7 |
| prod-forge | 6, all the same | 6, all the same | `Todo.userId`: 4 of 4; none outside | `Todo`: 1 of 1 |
| next-admin | 0 compared (runner crash) | untested | untested | untested |
| nextcrm | setup failed | untested | untested | untested |
| aulianza.id | setup failed | untested | untested | untested |

## Unexpected findings

- **Flags in unchanged or additive cases:** none, so there's nothing to classify (`classification.json` is empty).
- **The 3 "outside" flags in crawlseo's rename are correct detections**, adjudicated from their SQL:
  - `site.create()` inserts `"userId"` in an unqualified INSERT column list;
  - two `deleteMany()` calls use `Site.userId` through a subquery alias, `"t0"."userId"`.

  The predeclared check matches only `"schema"."Site"."userId"`, so it counted them as outside.
- **No missed detections.** Every unflagged call whose SQL mentions the renamed column uses another table's column of that name, or couldn't run at baseline.

## Defect found (not fixed during the evaluation)

**The Prisma runner crashes with `@prisma/adapter-pg` 6.12** (and possibly other pre-6.16 adapters): a regression introduced in `ea2f70d`.
- To capture the failing statement as evidence, the runner passes the adapter a `pg.Pool`.
- Adapter 6.12.0 takes its argument as connection options, hands the Pool object to `pg`, and the connection fails with `ERR_INVALID_ARG_TYPE` outside any handler. The whole runner process exits.
- All calls of a project in that configuration are reported as not run, with the reason "Crashpad's Prisma runner exited without results". They're never counted as passing.
- Reproduced outside the evaluation with the cached generated client: a connection-string adapter works, and a Pool adapter crashes.

## Acceptance criteria

| Criterion | As computed by the predeclared script | Note |
|---|---|---|
| C1, coverage (≥ 3 of 6 targets compare ≥ 25 calls) | **FAIL**: 2 of 6 (crawlseo, velobase) | prod-forge (11 call sites in all) and next-admin (20) couldn't reach 25 even if everything ran |
| C2, fidelity | PASS: 86 of 86 sampled calls match, no gaps | |
| C3, no false positives | PASS: 0 flags in unchanged or additive cases | |
| C4, detection (≥ 2 tested breaks; exact) | **FAIL as computed**: crawlseo rename "52/52 caught, 3 outside" | Adjudicated: the 3 are affected calls the check's matcher didn't recognize. Every one of the 6 tested breaks caught exactly its affected calls. |
| C5, visibility | PASS: every target that compared nothing has its reason recorded | |

**Overall, by the predeclared rule: not passed.** The unmet criterion is **C1, coverage**. C4 fails as computed, and the adjudication above shows that failure comes from the check, not from detection.
