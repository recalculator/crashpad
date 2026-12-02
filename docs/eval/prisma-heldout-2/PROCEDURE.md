# Held-out evaluation 2: predeclared procedure

Written and committed before any repository was selected or examined.

**Implementation:** frozen at `1aa2653`. Evaluation runs use a commit whose `src/` is identical to `1aa2653`. Only `scripts/eval/` (selection, budgets, case filter) and docs differ, and that's checked before running. No implementation change is made during the evaluation; corrective work belongs in a later revision.

## Selection (metadata and narrow checks only)

`scripts/eval/select-heldout.ts selection.json`:
- **Candidates:** GitHub repository search `prisma language:TypeScript stars:>=1000 pushed:>=2026-10-01 archived:false fork:false`, taken in star order.
- **Skipped:** repositories examined before (`selection.json` `exclude`).
- **Checks per candidate:**
  - the default branch's HEAD;
  - the file tree;
  - the `datasource` block of each `.prisma` file (provider only);
  - the root lockfile's `@prisma/client` version.
- **Eligible:** a PostgreSQL datasource; at least one committed `migrations/<name>/migration.sql`; Prisma 4.7.0 to 7.x.
- **Pinned:** the first **5** eligible repositories, at the HEAD read during selection. Every candidate considered is recorded with its outcome in `selected.json`.

No application source is read during selection.

## Cases (`protocol.json`, `scripts/eval/prisma-eval.ts`)

Per pinned repository:
1. **Configuration:** Crashpad's own discovery. No explicit configuration is added; a repository discovery can't configure is reported as excluded at that stage.
2. **Static coverage:** call sites discovered, arguments reconstructed, reasons for the rest.
3. **unchanged:** a commit with the revision's exact tree. Every compared call should be the same, and any difference is a false positive or noise. It also carries the **fidelity** sample: 40 calls, seed 20261202, against the project's own generated client.
4. **breaking-rename and breaking-required:** synthetic mutations on the probe model, the one with the most reconstructed calls, chosen mechanically from the schema.
5. **Controls:** historical changes, the **3** most recent first-parent commits at or before the revision that add a migration folder, each against its first parent.

## Budgets

20 minutes per case and 120 minutes per repository. A case over budget is stopped and reported as timed out. A repository over budget runs no further cases, and those are reported as not run. Nothing is rerun or replaced because of its results. A rerun would only be for infrastructure failures, as a new attempt with the original kept.

## Classification of findings

Each flag is classified as:
- an intended migration effect;
- a deploy-window incompatibility;
- a confirmed application bug (confirmed outside Crashpad, for example by a later upstream fix);
- a false positive;
- unresolved.

Synthetic mutations are scored against their expected outcome; they aren't bugs.
