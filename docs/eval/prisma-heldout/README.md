# Held-out evaluation of Prisma model-call coverage

Four repositories were pinned on 2026-11-30, before the implementation, in `protocol.json`. The implementation and the procedure (`PROCEDURE.md`) were frozen at commit `2f9b319`, and the evaluation ran once from that clean tree. Its reports are in `results/attempt-1/`, exactly as produced; `results/attempt-1/results.md` is the generated summary.

## Result: no Prisma model call could be tested

| Repository (revision) | Prisma | Model call sites found | Reconstructed | Compared | Why |
|---|---|---|---|---|---|
| formbricks/formbricks (`aa4a0a55b26f`) | 7.10.0 | — | — | — | **Not eligible** under the frozen rule: its schema is split across `packages/database/schema/*.prisma` and its migrations are in `migration/`, configured through `prisma.config.ts`. The rule only recognizes `prisma/schema.prisma`, `schema.prisma`, `prisma/schema/` and `package.json` `prisma.schema`. |
| hoppscotch/hoppscotch (`f690151d3f26`) | 7.10.1 | **0** | 0 | 0 | Prisma 7 isn't supported. Discovery also found **no** model call: the backend's `PrismaService extends PrismaClient` and is injected into NestJS services, which call `this.prisma.<model>.<action>()`. About 227 such call sites exist (a text search, not a measurement); discovery doesn't follow clients provided by dependency injection. |
| lukevella/rallly (`3e8acf989b3d`) | 7.8.0 | 363 | 0 | 0 | All 363 blocked. The recorded reason is "PrismaClient options that change queries": the client is created with `{ adapter: new PrismaPg(…) }`, Prisma 7's required driver adapter. The adapter doesn't change queries, so that reason is imprecise; the version (Prisma 7) would have blocked the calls anyway. |
| umami-software/umami (`dbb8d606fbd4`) | 7.10.0 | **0** | 0 | 0 | Prisma 7 isn't supported. Discovery also found **no** model call: queries go through `prisma.client.<model>.<action>()`, where `prisma` is a default-exported object holding the client. About 105 such call sites exist under `src/` (a text search); discovery doesn't follow a client reached through another object's property. |

Totals over the held-out set: **363 model call sites discovered** (plus about 330 not discovered, estimated by text search), **0 supported, 0 compared, 0 candidate-only executions, 0 failures, 0 inconclusive.** No synthetic known-good or breaking case could be built: each needs at least one reconstructed call (`probe.json` is empty for all three eligible repositories).

The controls (the 5 most recent migration-adding commits per eligible repository, 15 cases) ran:
- hoppscotch: 5 × "No application query could be compared".
- umami: 5 × one raw query compared, the same (plus one candidate-only raw query in af1b6c6).
- rallly: 4 × 2–3 raw queries compared, all the same. e444def exits 2 under the migration-history rule ("Migration history was rewritten").

## Flag classification

No query-level flag occurred: no regression and no changed result in any of the 15 controls. The one exit-2 case (rallly e444def) comes from the migration-history rule, which is outside this milestone's scope; it was not investigated further.

## What the held-out run found

1. **The supported range missed the target population.** All four repositories, chosen as active open-source Prisma + PostgreSQL projects, had moved to Prisma 7 by the pinned revisions. Supporting Prisma 7 (driver adapter, `prisma.config.ts`, the `prisma-client` generator) is a prerequisite for this feature to apply to current projects.
2. **Unsupported behavior was invisible in two of four reports.** umami's control reports said "1 of 1 compared application query behaves the same after the migration" and never mentioned its model calls. hoppscotch's said "No application query could be compared" with nothing found. Fixed after the held-out run in `e636436`: when a project depends on `@prisma/client` and no model call ran, the report, its gaps list and its headline say why (an unsupported version, or no model call recognized, naming the patterns discovery doesn't follow). Verified by regenerating hoppscotch control 1824990 outside the results folder. The headline now ends "Prisma model calls weren't tested (see coverage)".
3. **The eligibility rule missed one layout** (formbricks). That rule was frozen and is not changed for this attempt.

## Changes after the freeze

These were made after attempt 1 and are not reflected in its reports:

| Commit | Change | Prompted by |
|---|---|---|
| `1908110` | Defensive hardening of statement capture (marker statements bracket each call in Prisma's query log). **Not a confirmed root-cause fix**: the CI failure it guards against (run 46562738363, PostgreSQL 15, attempt 3: a write reported as written on only one database) was not reproduced. | CI, not the held-out run |
| `f7cc75b` | Incomplete capture, or identical baseline runs that disagree on the written tables, makes a write inconclusive, never a pass; writes matched on their result only are counted and named in the headline; deterministic tests for missing, delayed and reordered log events. | CI, not the held-out run |
| `e636436` | Reports say when a Prisma project's model calls weren't tested. | Held-out finding 2 |

Any later run on these four repositories is a **repeated evaluation on examined repositories**, not a held-out test. None has been run: with every repository on Prisma 7, the code changes above can't change their coverage numbers.
