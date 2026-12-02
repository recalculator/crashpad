# Post-evaluation development run: next-admin after the adapter 6.12 fix

**This run is not part of the release evaluation.** The release evaluation (`../prisma-release/`, frozen at `ea2f70d`, run at `c3f5151`) and its `acceptance.json` are unchanged. It didn't pass, and this run doesn't change that.

- **Code:** `5d42a87`, which fixes the runner crash with `@prisma/adapter-pg` 6.12. Run at `c451b18` from a pinned worktree, kept awake.
- **Cases:** the same cases and procedure as the release evaluation: unchanged with 40-call fidelity, seed 20261203; additive; breaking cases aimed at what ran.
- **Redaction:** Prisma's error messages embed the local toolchain path. That path was replaced with `~` in two files (`results.json`, `breaking-rename/report.json`). Nothing else was edited.

| | Release evaluation (frozen) | This run (`5d42a87`) |
|---|---|---|
| Discovered / reconstructed | 20 / 20 | 20 / 20 |
| Compared (unchanged) | 0: the runner crashed, and all 20 calls were reported as not run | **20**, all the same |
| Fidelity (own `prisma-client`) | — | **20/20**, including 6 writes' stored data |
| additive | untested | 20, all the same |
| breaking-rename (`Post.tags`) | untested | **6 of 6** affected calls flagged, none outside |
| breaking-required (`Category`) | untested | **1 of 1** insert flagged |
