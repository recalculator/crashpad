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

Attempt 2 shows `Prisma: ?` because the evaluation script recorded the project's Prisma setup only when at least one call was reconstructed. The script now records it anyway. The attempt was not rerun for this.

## What they showed

**Documenso (attempt 1):**
- 744 call sites; 688 arguments reconstructed.
- Known-good: 449 calls compared with baseline SQL, all identical. 30 couldn't run at baseline. Fidelity: 30 of 30 sampled calls produced the same SQL with the project's own generator block.
- Breaking rename (`Document.qrToken`): 42 of 42 expected calls flagged, none outside the expected set.
- Breaking required column: 0 of 0. The only `Document` inserts couldn't run at baseline because of a synthetic-data limit: every `DocumentData` row was already linked through a one-to-one key.
- Controls (the 5 most recent migration-adding commits): four clean. 3409aae flagged one call, classified below.

**Cal.com (attempt 2):** 960 call sites, none reconstructed. Every client is wrapped by `excludeLockedUsersExtension`, a `$extends` query extension that can rewrite queries at runtime, so Crashpad reports the calls as unsupported rather than guess. Controls 4081d11 and e2add3f exit 2 under the migration-history rule (migrations added out of order). The other three ran no Prisma calls.

## Flag classification

| Case | Call | Class | Reasoning |
|---|---|---|---|
| Documenso control 3409aae | `organisationGlobalSettings.create()` → P2011 | **Real, deploy-window** | The migration adds `emailDocumentSettings JSONB NOT NULL` with no default, and the old code doesn't set it. Old code running against the migrated database fails until the new code is deployed. If code and migration ship together this isn't a production bug, but it is the incompatibility Crashpad checks for. |

## Changes made because of this set

- Candidate-only calls that fail on input-dependent errors (P2002/P2003/P2025 and similar, or SQLSTATE classes 22/23) are now inconclusive, not regressions. Earlier backtest runs of Documenso #1895 and #2040 (before this folder existed) produced 13 such false positives.
- In-place mutation of a `const` (`push`, `x.a =`, `Object.assign`, `delete`) makes the value a runtime value. This was a pre-existing bug that also affected raw-SQL value arrays.
- Query-compiler (`engineType = "client"`) support through `@prisma/adapter-pg`, plus Crashpad's own DMMF generator, because the reduced runtime DMMF lacks required-ness and enums.
- Shallow repository caches are unshallowed so control commits resolve.
