# Held-out evaluation 2: results

- **Implementation:** frozen at `1aa2653`.
- **Evaluation commit:** `0e21c68`. Its `src/` is identical to `1aa2653`; only `scripts/eval/` and docs differ.
- **Procedure:** predeclared in `PROCEDURE.md` (committed in `7c6f1ec`, before selection).
- **Selection:** `selected.json`, every candidate with its outcome.
- **Reports:** `results/attempt-1` (all four repositories) and `results/attempt-2` (comp only), kept exactly as produced. Summaries are in each attempt's `results.md`.

## Selection

The predeclared search returned 26 candidates. **4 were eligible**, not the 5 the procedure asked for, and the criteria weren't widened.

| Repository | Revision | Prisma |
|---|---|---|
| elie222/inbox-zero | `13c52bb991d1` | 7.10.1 |
| ghostfolio/ghostfolio | `df7b81384cd1` | 7.10.1 |
| Snouzy/workout-cool | `d52f9f62d2a5` | 6.10.1 |
| trycompai/comp | `5f610275bdaf` | 7.6.0 |

The other 22 candidates were already examined (3), or had no Prisma schema (8), no PostgreSQL datasource (6), no committed migrations (2), or no lockfile version found (3). `selected.json` records the first reason that applied to each.

## Attempts

| Attempt | What | Outcome |
|---|---|---|
| 1 | all four | inbox-zero, ghostfolio and workout-cool ran every case within budget: no timeout, no case left unrun. **comp: infrastructure failure**: its clone failed (`curl 56 Recv failure: Connection reset by peer`) before any case. |
| 2 | comp only (infrastructure rerun, allowed by the procedure) | Excluded at the configuration stage (below). |

## Results by stage

| | inbox-zero | ghostfolio | workout-cool | comp |
|---|---|---|---|---|
| Model call sites discovered | 1,392 | **1** (about 153 by text search) | 214 | 0 |
| Arguments reconstructed | **0** | 1 | 207 | — |
| Reached the runner | 0 | 1 (client not prepared) | 207 | — |
| Inputs couldn't be chosen | — | — | 20 (4 of them rejected by Prisma: a Crashpad input bug) | — |
| Ran on the baseline | 0 | 0 | 155 | — |
| Failed at baseline | — | — | 32: 19 a confirmed project bug (below), 9 unique, 4 foreign key | — |
| **Compared** | **0** | **0** | **155**, all the same in the unchanged case | — |
| Fidelity (own client) | — | — | **40/40** (transactions 8, writes 17, relations 12, variants 8) | — |
| Why coverage stopped | Every call is on a client with a callback-form extension built at runtime (`Prisma.defineExtension((client) => client.$extends({ result, query }))`, transparent token encryption). Crashpad can't read its scope, so it blocks all calls and says why. | (1) Its services import `PrismaService` through aliases defined in `tsconfig.base.json` (an Nx monorepo), which Crashpad doesn't read, so the injected client isn't recognized. (2) The schema declares two Prisma Client generators, and Crashpad refuses that. | — | **Excluded at configuration**: five Prisma schemas across packages. The harness's predeclared rule took the first (`apps/api`), whose package has no migrations; the 292 migrations are in `packages/db`. Discovery found no model call sites (not investigated). |

Totals: 1,607 call sites discovered (plus about 153 not discovered in ghostfolio), 208 reconstructed, and **155 compared, all in one repository**.

## Cases

| Repository | Case | Kind | Result |
|---|---|---|---|
| workout-cool | unchanged | identical tree | 155 compared, all the same. No false positive. |
| workout-cool | breaking-rename (`user.firstName`) | synthetic mutation | 1 of 1 calls using the column flagged, none outside |
| workout-cool | breaking-required (`user`) | synthetic mutation | **nothing tested**: no insert into `user` ran |
| ghostfolio | unchanged, breaking-rename, breaking-required | identical tree / synthetic | nothing compared (client not prepared) |
| inbox-zero | unchanged | identical tree | nothing compared (all calls blocked); no breaking case could be built (no reconstructed call to choose a probe from) |
| workout-cool | controls a1bd2b2, f4be0b7 | historical | A migration fails, with or without data. a1bd2b2 adds a squashed `20250101000000_baseline` that sorts before existing migrations (`type "UserRole" already exists`); f4be0b7 adds a column that already exists. |
| workout-cool | control a329795 | historical | Baseline setup fails: a migration alters `workout_sessions` before any migration creates it |
| inbox-zero | controls 11ba08c, bf62210 | historical | Clean, but nothing compared |
| inbox-zero | control 7d552e7 | historical | Exit 2: the migration-history rule ("Migration history was rewritten") |
| ghostfolio | controls bdf122a, 51bcfe6, 05a4c22 | historical | Nothing compared |

## Findings, classified

| Finding | Class | Evidence |
|---|---|---|
| workout-cool: 19 calls fail on the baseline with P2022, `user.onboardingPreferences` doesn't exist | **Confirmed application bug** (schema/migration drift) | The schema has had `onboardingPreferences Json?` since 2026-03-28 (`0a28510`). No migration creates it, at the pinned revision or since. The project deploys with `prisma migrate deploy` (`scripts/setup.sh`, `migrate:prod`). Upstream: open issue #208 and open, unmerged PR #209 "fix(prisma): add migration for user onboardingPreferences". Crashpad reported these calls as failing at baseline, not as a named drift finding. |
| workout-cool rename: 1 regression | Expected outcome of a **synthetic mutation** | Not a bug. |
| workout-cool controls a1bd2b2, f4be0b7, a329795: migrations fail | **Unresolved** | Migration-history inconsistencies in the repository (a squashed baseline added with an early timestamp, a duplicated column, a migration before its table). Crashpad's result is accurate for applying the migrations in order. Whether production was affected depends on how the maintainers resolved them, which isn't visible. |
| inbox-zero control 7d552e7: history rewritten | **Unresolved** (a history-rule outcome, not a query finding) | |
| False positives | **none observed** | The only unchanged case that compared anything (workout-cool, 155 calls) flagged nothing. |
| Intended migration effects, deploy-window incompatibilities | **none observed** | No control compared any call: their migrations failed or nothing ran. |

## Defects and gaps found (for a later revision; nothing was changed during the evaluation)

1. **Input bug:** for a list column filter (`availableRegions: { hasSome: … }`), Crashpad nested a sampled whole-array value (`hasSome: [ [] ]`), which Prisma rejects. 4 calls were reported as not run.
2. **Discovery:** path aliases in `tsconfig.base.json` (and, likely, `extends` chains) aren't read.
3. **Schemas declaring several Prisma Client generators** are refused.
4. **Monorepos with several schemas and packages:** the evaluation harness picks the first schema, and Crashpad's discovery doesn't pick the package with migrations.
5. **Callback-form extensions with computed scopes** block every call. They stay unsupported by design, but on inbox-zero that means 0 of 1,392 calls ran.
6. **Reporting:** schema/migration drift shows up only as calls failing at baseline, not as a named finding.

## What this says about the supported scope

Where Crashpad ran (workout-cool), it was accurate:
- calls matched the project's own client (40/40);
- the unchanged case flagged nothing;
- the synthetic rename was caught exactly;
- it exposed a real, upstream-acknowledged bug.

But only **1 of 4** selected repositories got any comparison. The rest were stopped by project layouts and client setups outside the supported scope, plus one harness rule. The supported scope works; it doesn't yet cover most current Prisma projects in this sample.
