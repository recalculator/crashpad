# Prisma model calls (beta)

Crashpad can run some of a Prisma project's model calls (`findMany`, `update`, …) on the database before and after a pull request's migrations, through Prisma's own engine, and compare them. This is a narrow beta. It works on some Prisma projects and not on others, and the evaluation below didn't meet its own coverage criterion. Read the scope and the measured results before relying on it.

## What's supported

**Versions and database**
- `@prisma/client` 4.7.0 through 7.x, as the project's lockfile resolves it. Crashpad installs that exact version into its own directory, with lifecycle scripts disabled, and generates the client there.
- PostgreSQL datasources only.
- **Prisma 7, or Prisma 6 with the query compiler (`engineType = "client"`):** calls run through `@prisma/adapter-pg` at the same version.
- **Several Prisma Client generators** in one schema: Crashpad uses the one whose output the client imports from. When that can't be told, the calls aren't run, and the report says why.

**Schemas and migrations**
- One schema file, or a multi-file schema folder (subfolders included).
- Paths from `prisma.config.ts`, read without running it (string paths, or `path.join` over `__dirname`).
- In a monorepo with several schemas, a target is chosen only when exactly one schema's package has committed migrations. Otherwise the candidates are listed.

**Clients Crashpad recognizes**
- `new PrismaClient()` reached through imports and tsconfig path aliases, `extends` chains and `tsconfig.base.json` included;
- clients returned by project functions;
- clients held in exported objects (`db.client.user…`);
- classes that extend `PrismaClient` and are injected through typed constructor parameters (as in NestJS);
- class fields.

**Client options**
- Supported: `log`, `errorFormat`, `transactionOptions`, `datasources`/`datasourceUrl`, and a static global `omit`, which Crashpad's client applies too.
- `new PrismaPg(…)` or `new PrismaNeon(…)` adapters with connection settings. A `schema` option taken from runtime configuration is treated like the database URL.

**Extensions**
- A query or result extension blocks only the model operations it names; the client's other calls run.
- `@prisma/extension-read-replicas` and `prisma-extension-kysely` are accepted.

**Arguments**
- Reconstructed from source.
- Runtime values are filled with synthetic inputs (below).
- A runtime choice between query parts (`flag ? {…} : {…}`) runs as labeled variants, at most 8 per call site.
- Arguments a helper builds from its parameters are rebuilt from each direct caller, at most 5.

## Not supported (shown in the report, never counted as passing)

- Prisma before 4.7 or 8 and later; databases other than PostgreSQL.
- Extensions whose scope is built at runtime (callback form), `$use` middleware, and client options Crashpad can't read: all calls on that client.
- Arguments that are whole objects only known at runtime with no direct caller fixing them, `this.<field>` arguments, and spreads of runtime objects.
- Discovery stops after 4,000 files.
- Migrations a project generates at deploy time.
- A monorepo where several packages have migrations, unless configured.
- Migrations that need a database extension the test PostgreSQL lacks, such as pgvector: the baseline fails.

## Synthetic inputs and data

- Every check runs on generated data, not production data.
- Runtime values in a call are sampled from that data, generated, or fixed defaults (take/skip/sort). Each finding lists them, and related values in one filter come from one row.
- A call that behaves the same is evidence for those inputs only.
- A call that fails at baseline because the schema expects a column the migrations don't create is reported as a schema/migration disagreement on Crashpad's database. It says nothing about a deployed database.
- Calls inside an interactive `$transaction` run on their own, without the transaction's earlier statements.

## Measured results

### Release evaluation

Six projects were selected mechanically from GitHub metadata, from 48 candidates, before their code was examined (`docs/eval/prisma-release/`). The implementation was frozen during the evaluation. All counts are for the unchanged case, a commit with the same tree.

| Project (Prisma) | Model calls found | Reconstructed | Compared | Sampled fidelity vs. the project's own client |
|---|---|---|---|---|
| crawlseo/crawlseo (6.19.3) | 166 | 160 | 153 | 40 of 40 matched |
| velobase/velobase-harness (6.19.0) | 619 | 583 | 540 | 40 of 40 matched |
| prod-forge/backend (7.10.1) | 11 | 10 | 6 | 6 of 6 matched |
| premieroctet/next-admin (6.12.0) | 20 | 20 | 0 (a Crashpad runner crash, since fixed; see below) | — |
| pdovhomilja/nextcrm-app (7.10.1) | 23 | 23 | 0 (its migrations need pgvector) | — |
| aulianza/aulianza.id (4.16.2) | 0 | — | 0 (its migrations are MySQL under a PostgreSQL schema) | — |

- **Fidelity** is sampled evidence. For the sampled calls only, SQL, parameters, results and stored data matched a client generated from the project's own Prisma configuration.
- **Unchanged and additive cases** (a nullable column added) flagged nothing on the three projects that compared calls.
- **Targeted breaks** were tested only where an affected call ran:

  | Project | Renamed column: affected calls flagged | New required column: inserts flagged |
  |---|---|---|
  | crawlseo | 55 of 55 | 5 of 5 |
  | velobase | 77 of 77 | 7 of 7 |
  | prod-forge | 4 of 4 | 1 of 1 |

  No other call was flagged. The evaluation's own check miscounted 3 of crawlseo's flags; they're explained in `docs/eval/prisma-release/C4-MATCHER.md`.
- Breaks on the other three projects are **untested**.
- **The evaluation didn't meet its coverage criterion:** 2 of 6 projects compared at least 25 calls, against 3 required.

### After the evaluation (development, not part of it)

The runner crash with `@prisma/adapter-pg` 6.12 was fixed afterwards. A development run on next-admin then compared 20 of 20 calls. Sampled fidelity was 20 of 20, the renamed column was caught on 6 of 6 calls, and the required column on 1 of 1 insert (`docs/eval/prisma-postrelease-dev/`).

## What these results don't show

They don't show coverage of Prisma projects in general, the absence of false positives in general, or that a migration is safe in production. They're measurements on these projects, with synthetic data and inputs.
