# Evaluation records

Each evaluation folder here keeps its procedure, protocol, selection record, summaries (`results.md`, `results.json`), acceptance output and README.

The raw per-case records aren't in this tree, to keep the release diff reviewable: each case's `case.json`, `report.json`, `stdout.json` and `run.log`, plus the `config.json`, `static-coverage.json` and `probe.json` files. They're unchanged in the repository's history, in commit **`b5525cb`** (the head of `feat/prisma-next` when this release was prepared), which this branch merges in.

- To read them: `git show b5525cb:docs/eval/<evaluation>/results/attempt-<n>/<repo>/<case>/report.json`
- To restore one folder: `git checkout b5525cb -- docs/eval/<evaluation>/results/attempt-<n>`

| Evaluation | What | Status |
|---|---|---|
| `prisma-heldout` | held-out attempt 1 (frozen `2f9b319`) | no model call compared (all Prisma 7) |
| `prisma-dev`, `prisma-dev2`, `prisma-dev3` | development runs | development only; attempt 1 of dev2 stopped (mixed code), attempt 4 of dev2 partial (stopped on request) |
| `prisma-fidelity` | fidelity checks on development repositories | development only |
| `prisma-heldout-2` | held-out evaluation 2 (frozen `1aa2653`) | 155 calls compared in 1 of 4 repositories |
| `prisma-release` | release evaluation (frozen `ea2f70d`) | **not passed** (C1); `acceptance.json` unchanged |
| `prisma-postrelease-dev` | next-admin after the adapter 6.12 fix | development only, not part of the release evaluation |
