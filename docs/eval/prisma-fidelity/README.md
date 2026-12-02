# Fidelity: Crashpad's client against each project's own generated client

Validation only (`CRASHPAD_PRISMA_FIDELITY`); never part of a check. For a stratified, seeded sample of calls that ran, Crashpad does three runs with the same inputs on the same database, each in a rolled-back transaction:
1. Crashpad's client (prisma-client-js, generated from the prepared schema);
2. a reference client generated from the **project's own generator block**;
3. Crashpad's client again, to find values that differ between identical runs, such as generated ids and `now()`.

SQL, parameters, results and stored data (for writes) are then compared.

How the reference is built and used:
- **The `prisma-client` generator** (used by all three runnable repositories) emits TypeScript. Its module wiring is set to ES modules with `.ts` imports, so Node loads it directly with type stripping. That changes how its files import each other, not how queries are built. No application module is imported.
- **Calls on extended clients** get an identity query extension with the project's recorded scope. That checks the scoping assumption, not the project's extension code, which is never run.
- **Read-replica clients** get the real `@prisma/extension-read-replicas` at the project's version, with the replica pointed at the same database.

## Results

| Attempt | Code | hoppscotch | rallly | umami |
|---|---|---|---|---|
| 1 | `63478c0` | 80/80 match (29 writes' stored data) | 80/80 (30) | 80/80 (43) |
| 2 (final head) | `1aa2653` | 80/80 | not rerun | 80/80, all 80 through read replicas (43 writes) |

There were no mismatches and no gaps: every sampled call was compared on every dimension. umami's read-replica calls were only marked from `1aa2653` on. Before that fix, a function returning differently configured clients kept only the first path's properties.

Categories covered in these repositories: relations, interactive transactions, variants, writes, reads and read replicas. **No runnable development repository has `omit` clients or calls on extended clients**: formbricks has `omit` but can't run here, and Cal.com's extended clients are in the earlier development set. Those two categories are covered only by the integration fixture (`test/integration/prisma-model.test.ts`, Prisma 7.10.1 with `prisma-client`). Its negative check, with `omit` disabled on Crashpad's side only, reports exactly the two omit calls as SQL and result mismatches.

## Gaps

- Not checked against a project's own extension code. The identity extension tests Prisma's scoping, not what an application's extension does inside its scope; those calls are never run.
- Calls inside interactive transactions are compared on their own. Earlier statements of the transaction don't run, in either client.
- Fidelity holds for these Prisma versions (7.8.0, 7.10.0, 7.10.1) and for the earlier development set (Documenso 6.8.2, prisma-client-js: 30/30 SQL matches).
