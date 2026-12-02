# Proposed next milestone: Prisma model-query coverage

**Status:** implemented on branch `feat/prisma-model-coverage` (PR #17, not merged) for Prisma 4.7–6.x. Evaluated on two development repositories and four held-out repositories; on the held-out set no model call could be tested, because all four use Prisma 7. Results: [held-out](../eval/prisma-heldout/README.md), [development](../eval/prisma-dev/README.md). The proposal below is kept as written.

## Problem

Crashpad doesn't test Prisma model calls (`prisma.user.findMany(…)`, `update`, `upsert`, …). It finds them and lists them as not tested, but they're most of the queries in a typical Prisma codebase. At Documenso's #1880 baseline, discovery found about 700 query sites. 696 were model calls; of the rest, the Kysely chains aren't tested either since the [library-version check](../support.md#queries-crashpad-finds-and-runs), because Documenso resolves kysely 0.26.3 and Crashpad compiles with 0.29. So on that project, Crashpad mostly checks whether migrations apply to generated data, plus a couple of raw queries.

## Constraint carried over

Don't guess SQL from method names. The SQL must come from Prisma's own engine, at the project's own Prisma version, and Crashpad must never import or execute application modules.

## Approach

1. **Static extraction of model calls.** Extend `src/queries/extract.ts` to turn `client.<model>.<action>(args)` into Prisma's JSON protocol query (`modelName`, `action`, `query`), using the existing bounded interpreter.
   - Runtime values become typed placeholders. Each placeholder's type comes from the model's field in the baseline `schema.prisma`, read through Prisma's DMMF.
   - Arguments that can't be reconstructed are reported, with a reason. Examples: spreads of runtime objects, conditionally built `where` objects, and `select` shapes from variables.
2. **Execution through Prisma's engine.** Generate a Prisma Client from the **baseline** `schema.prisma`, with the Prisma version the project's lockfile resolves, into Crashpad's own temporary directory. Run each extracted call on both databases, inside Crashpad's existing rolled-back, time-limited transaction.
   - Using the baseline client on the migrated database is exactly what happens when a migration deploys before the application code: Prisma Client with the old schema, against the new database.
   - This runs Prisma's code, never the application's.
   - Engines are downloaded at the project's Prisma version. This runs on the repository's own GitHub Actions runner or locally, never on the hosted service.
3. **Out of scope, and reported as such:**
   - Client extensions with `query` or `result` components, and middleware ($use), since they change behaviour at runtime;
   - interactive `$transaction` callbacks, beyond the individual calls inside them that can be extracted;
   - Prisma versions older than the first one whose engine can be driven this way. Determining that version is part of the milestone.
4. **Reporting.** Compiled Prisma queries go in the same coverage table, with their own via (`prisma-model`), Prisma version and SQL. Version mismatches and unsupported arguments are listed, never counted as passing.

## Evaluation that avoids tuning to the benchmark

**Two separate sets.**
- **Development set:** projects already examined in this repository, which may be used freely while building: Documenso (all pinned commits in `docs/backtests`) and Cal.com (`calcom/cal.diy`).
- **Held-out set:** fixed now, before any implementation. Nobody reads its application code, or runs Crashpad on it, until the milestone's code is frozen.

| Repository | Revision (pinned 2026-11-30) |
|---|---|
| `formbricks/formbricks` | `aa4a0a55b26fc7a9fcb745f4d453bca141c270b9` |
| `hoppscotch/hoppscotch` | `f690151d3f262c97305f87ddf141c6c39699b21e` |
| `lukevella/rallly` | `3e8acf989b3ded4673bcb61032cf1b87735f6202` |
| `umami-software/umami` | `dbb8d606fbd4e99220fb83bcb4abad3e0f97f42a` |

**Eligibility.** Eligibility (Prisma, a PostgreSQL datasource and SQL migrations) is checked by a script that reads only `schema.prisma`'s datasource block and the migrations directory listing. If a repository fails it, it is dropped and reported as dropped, not replaced by a hand-picked one.

**Denominator.** The denominator is every Prisma model call site that discovery finds in non-test source at that revision. The same scan is used for both sets and is never narrowed afterwards. For each repository, report:
- found;
- extracted to a protocol query;
- executed on both databases;
- same, different, and couldn't run at baseline;
- unsupported, broken down by reason (dynamic arguments, extensions, version, unrecognized client, …).

**Fidelity check.** For a random sample of 30 executed call sites per held-out repository (fixed seed), compare the SQL Crashpad's path produced with the SQL the project's own Prisma Client logs for the same call. That comparison runs in a local validation harness, not in the product or the hosted service. Mismatches are reported as fidelity failures.

**One shot.**
- The held-out set is run once, after the code is frozen.
- The results are committed as they come out, including failures.
- Any later change that would be motivated by those results makes that set a development set. A new held-out set, pinned in advance, is then needed for the next claim.

**Controls.**
- On each held-out repository, the five most recent pull requests that add migrations are run as controls. They're chosen by date, not by content.
- Every failure or difference is classified as one of:
  - a failure on synthetic data of unknown application validity;
  - a demonstrated failure on application data, which needs an upstream issue or fix to back it;
  - a false positive.

## Exit criteria (proposed)

- Coverage is published for every held-out repository, with the full denominator and reasons, whatever the numbers turn out to be.
- No query is reported as tested unless Prisma's engine at the project's version produced its SQL.
- Zero fidelity mismatches in the sample, or each mismatch explained and its query class moved to unsupported.
- The README and support page show the measured held-out coverage, not development-set numbers.
