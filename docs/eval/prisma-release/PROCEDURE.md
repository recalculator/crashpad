# Release evaluation: predeclared procedure

Committed before any repository was selected.

## Freeze

- **Implementation (`src/`):** frozen as of `ea2f70d`. Unchanged through this commit, and checked again before running.
- **Harness changes** in this commit (`scripts/eval/` only):
  - synthetic cases aimed at what actually ran (`probe: "executed"`);
  - the acceptance script.
- No implementation change during the evaluation.

## Selection (metadata and narrow checks only)

- **Search:** `prisma language:TypeScript stars:>=300 pushed:>=2026-09-01 archived:false fork:false`, in star order. This is broader than evaluation 2 (300 stars instead of 1,000; pushed since September instead of October), decided in advance because evaluation 2 found only 4 eligible of 26.
- **Excluded:** the 11 repositories examined before (`selection.json`).
- **Eligible:** the same rules as evaluation 2, using only the file tree, the schema's datasource block and the root lockfile:
  - a PostgreSQL datasource;
  - at least one committed `migrations/<name>/migration.sql`;
  - `@prisma/client` 4.7.0 to 7.x;
  - a file tree GitHub lists in full.
- **Target count:** the first **6** eligible repositories, pinned at the default branch's HEAD. If fewer are found, the evaluation runs with what was found and reports the shortfall.
- **Every candidate considered is kept in `selected.json` with its outcome.**

### Known limitations: selected repositories that hit them stay selected, with the outcome shown

These are not eligibility filters:
- Prisma calls on a client whose extension is built at runtime (callback form) aren't run.
- Discovery stops after 4,000 files.
- Migrations a project generates at deploy time aren't available.
- A database extension the local PostgreSQL lacks (pgvector …) makes the baseline fail.
- A monorepo where several packages have committed migrations has no target.
- Arguments only known at runtime that no direct caller fixes, `this.<field>` arguments and runtime spreads aren't reconstructed.

## Cases, sampling, budgets

Per selected target, configured by Crashpad's own discovery and target enumeration, with no explicit configuration:
1. **unchanged:** a commit with the revision's exact tree. It carries the fidelity sample (40 calls, seed 20261203) against the project's own generated client.
2. **additive:** a nullable column added to the table of the column used by the most compared calls in the unchanged case.
3. **breaking-rename:** that column renamed. The expected outcome: exactly the compared calls using it are flagged.
4. **breaking-required:** a NOT NULL column without a default, added to the table with the most inserts compared in the unchanged case. The expected outcome: those inserts are flagged.

A case with no such target (nothing compared, no insert compared) isn't run and is marked **untested**. There are no historical controls in this evaluation.

**Budgets:** 20 minutes per case, 90 minutes per repository. Runs are kept awake (`caffeinate -i`). Timeouts, failures and infrastructure reruns (as new attempts, originals kept) are recorded. Nothing is rerun because of its results.

## Acceptance criteria (all must pass)

- **C1, coverage:** at least half of the selected targets (rounded up) compare at least **25** calls in the unchanged case.
- **C2, fidelity:**
  - every target that compares calls has at least min(40, compared) sampled calls compared against the project's own client;
  - **no mismatch** in SQL, parameters, results or stored data;
  - uncompared samples are listed.
- **C3, no false positives:** no flag in any unchanged or additive case is a false positive. Every such flag is investigated and classified in `results/classification.json` before C3 is evaluated, and an unclassified flag fails C3. Classes: intended effect, deploy-window incompatibility, confirmed application bug, false positive, unresolved.
- **C4, detection:**
  - at least **2** targeted breaks are tested (an affected call ran);
  - in every tested break, every affected call that ran is flagged and no other call is.
- **C5, visibility:** every selected target that compares nothing has its reason in the record (no target, not supported, not reconstructed with reasons, discovery stopped early, or setup failure).

`scripts/eval/acceptance.ts` computes C1, C2, C4 and C5 from the reports, and C3 from the reports plus `classification.json`.

## Decision rule

- **All pass:** prepare #17/#19 for review as a narrowly documented beta, stating the exact supported scope and these measured results.
- **Any fails:** name the unmet criterion and recommend a smaller release scope or one targeted correction. No new development or evaluation cycle starts automatically.
