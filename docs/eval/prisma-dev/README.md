# Prisma model calls: development set

These two repositories were used **while building** Prisma model-call coverage. The
implementation was adjusted in response to what they showed, so these results are not
evidence for claims. The held-out results are in `../prisma-heldout/`.

Pins (`protocol.json`): documenso/documenso `ed4dfc9b5543`, calcom/cal.diy `ae027bb70e69`.
The procedure is the same as the held-out one (`../prisma-heldout/PROCEDURE.md`).

## Attempts

| Attempt | What | Why it was rerun |
|---|---|---|
| 1 | Documenso and Cal.com | — |
| 2 | Cal.com only | In attempt 1, Cal.com's `package.json` `prisma.schema` path (`apps/api/v2/../../../packages/prisma/schema.prisma`) wasn't normalized, which affected schema ownership. Fixed in `src/prisma/project.ts` with a unit test, then rerun. |
| 3 | Documenso only, at `d61728e` (after the freeze) | A repeat with the capture hardening (`1908110`, `f7cc75b`) and the result-only marking, to see whether they change the totals. |

Attempt 2 shows `Prisma: ?` because the evaluation script recorded the project's Prisma setup only when at least one call was reconstructed. The script now records it anyway. The attempt was not rerun for this.

## What they showed

**Documenso (attempt 1):**
- 744 call sites; 688 arguments reconstructed.
- Known-good: 449 calls compared with baseline SQL, all identical. 30 couldn't run at baseline. Fidelity: 30 of 30 sampled calls produced the same SQL with the project's own generator block.
- Breaking rename (`Document.qrToken`): 42 of 42 expected calls flagged, none outside the expected set.
- Breaking required column: 0 of 0. The only `Document` inserts couldn't run at baseline because of a synthetic-data limit: every `DocumentData` row was already linked through a one-to-one key.
- Controls (the 5 most recent migration-adding commits): four clean. 3409aae flagged one call, classified below.

**Cal.com (attempt 2):** 960 call sites, none reconstructed. Every client is wrapped by `excludeLockedUsersExtension`, a `$extends` query extension that can rewrite queries at runtime, so Crashpad reports the calls as unsupported rather than guess. Controls 4081d11 and e2add3f exit 2 under the migration-history rule (migrations added out of order). The other three ran no Prisma calls.

**Documenso attempt 3 (repeat with the post-freeze runner):** the same detections. Rename: 42 of 42. Control 3409aae: the same P2011 regression. Known-good: 449 compared, all the same; fidelity 30 of 30. No call was inconclusive because of incomplete statement capture, and no write was matched on its result only, in any case. Attempt 1 had no such write either: its reports contain no write whose stored data wasn't compared.

Compared counts moved by up to 2 between attempts 1 and 3, for example breaking-rename 447 → 449 and control-d1eb14a 428 → 426. Exactly two call sites flip, always between "same" and "couldn't run at baseline" with P2025 (record not found): `organisationGroup.delete({ where: { id, organisationId } })` and the same shape on `teamGroup`. Two causes combine:
- Documenso's own migrations backfill rows with random ids (`generate_prefix_id`, built on `gen_random_bytes`), so the baseline data differs from run to run.
- Crashpad samples each runtime field independently, so `id` and `organisationId` can come from different rows.

The call is then counted as not run, never as a pass, but the totals aren't exactly reproducible on projects whose migrations insert random data. Sampling related fields from one row would remove the second cause; it isn't implemented.

## Flag classification

| Case | Call | Class | Reasoning |
|---|---|---|---|
| Documenso control 3409aae | `organisationGlobalSettings.create()` → P2011 | **Real, deploy-window** | The migration adds `emailDocumentSettings JSONB NOT NULL` with no default, and the old code doesn't set it. Old code running against the migrated database fails until the new code is deployed. If code and migration ship together this isn't a production bug, but it is the incompatibility Crashpad checks for. |

## Changes made because of this set

- Candidate-only calls that fail on input-dependent errors (P2002/P2003/P2025 and similar, or SQLSTATE classes 22/23) are now inconclusive, not regressions. Earlier backtest runs of Documenso #1895 and #2040 (before this folder existed) produced 13 such false positives.
- In-place mutation of a `const` (`push`, `x.a =`, `Object.assign`, `delete`) makes the value a runtime value. This was a pre-existing bug that also affected raw-SQL value arrays.
- Query-compiler (`engineType = "client"`) support through `@prisma/adapter-pg`, plus Crashpad's own DMMF generator, because the reduced runtime DMMF lacks required-ness and enums.
- Shallow repository caches are unshallowed so control commits resolve.
