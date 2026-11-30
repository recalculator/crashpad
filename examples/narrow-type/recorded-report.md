<!-- Recorded by examples/narrow-type/record.sh with crashpad 0.5.0-beta.1 at commit a70e789; exit code 1. -->
## Crashpad check

❌ **Crashpad: 1 of 1 check(s) broke (partial coverage; see Coverage)** (exit 1)

Project commands (the project's own build/typecheck/test scripts, reported separately; they are not Crashpad checks): none found.

Baseline `main` (9b4f3e68ddc0) → candidate `change` (52385fd665e2). Configuration: discovered.

### Coverage

| Area | Status | What ran | Not covered |
|---|---|---|---|
| Database compatibility | ◐ partial | baseline database built (1 baseline migration(s)); 1 new migration(s) applied to the candidate; migration history validated; synthetic data generated in the baseline before cloning: 8 row(s) across 2 table(s) | 2 application queries were found in source but not run, because a candidate migration failed |
| API contracts | ○ optional, not set up | — | no OpenAPI document found (looked for openapi.{yaml,yml,json} in the project root, openapi/, api/, docs/, spec/) |
| Configuration and startup | ○ not configured | — | no lockfile: dependency versions may differ between the baseline and the candidate install; no "start" script in package.json; set app.start so Crashpad can run startup, runtime API, permission, and workflow checks; no environment schema (.env.example or env.schema.json); required variables cannot be validated; the environment schema does not name the database URL variable; Crashpad sets DATABASE_URL; no health endpoint is known (there is no OpenAPI document); readiness means the port accepts connections |
| Permissions | ○ optional, not set up | — | no permission scenarios (crashpad.http.json): access expectations must be stated explicitly and are never inferred |
| Application workflows | ○ optional, not set up | — | no workflow scenarios (crashpad.http.json) |

_Coverage is partial: areas marked partial, not configured, or unavailable were not fully verified. They are not counted as passing._

### Project commands

_The project's own scripts, run on both versions. A result here is about the build or the tests; it does not show database, API, permission, or workflow behavior._

- not run: no build command (package.json has no "build" script)
- not run: no test or typecheck command (package.json has no "test" or "typecheck" script, and none is configured as tests)

### Findings

| Area | Check | Result | Baseline | Candidate | Where |
|---|---|---|---|---|---|
| Database compatibility | `database:migration:db/migrations/002_narrow_total.sql` | ❌ regression | new in this change | failed | `db/migrations/002_narrow_total.sql:2` |

### Details

#### ❌ `database:migration:db/migrations/002_narrow_total.sql`: Migration db/migrations/002_narrow_total.sql

Migration failed: integer out of range. Applies to a database with no rows, and fails on Crashpad's synthetic rows. Those rows satisfy the schema's constraints, but whether your application can produce them is unknown: this shows the migration doesn't handle every schema-valid state, not that it fails on your data.

<details><summary>candidate: migration error</summary>

```
22003 integer out of range at db/migrations/002_narrow_total.sql:2:1
```
</details>

### Application queries

| Found in source | Compared on both databases | Same | Different | New, ran on migrated only | Didn't run at baseline | Inconclusive | Not tested (unsupported) |
|---|---|---|---|---|---|---|---|
| 2 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |

Database clients recognized: `node-postgres client (src/db.js:3)`.

<details><summary>1 file(s) or folder(s) excluded from discovery</summary>

- `db/migrations/`: migrations (applied as migrations, not application queries)

</details>

_A candidate migration failed, so no query was run against the migrated database._
_Results come from synthetic data and synthetic inputs; a passing query is evidence for those inputs, not for every production value._
_Only queries Crashpad could resolve statically were run. Queries built at runtime, Prisma model calls and unrecognized clients are listed as not tested._
_Builder queries were compiled with Crashpad's bundled library versions, which may differ slightly from the project's installed versions._
_Performance, query plans and production data volumes are not evaluated._

### Migration effects (observed in the disposable database)

- no change to existing tables, columns or values was observed
- locks observed: AccessExclusiveLock on public.orders (db/migrations/002_narrow_total.sql)
- duration: db/migrations/002_narrow_total.sql 10 ms

Statement warnings (from the SQL itself, not observed):

- `db/migrations/002_narrow_total.sql:2`: changes the type of total_cents, which can rewrite the table and change query results

_Measured on a small disposable database with synthetic rows; durations and locks don't predict production timing or downtime._
_Locks are the table locks the migration's transaction held when it finished (PostgreSQL keeps them until COMMIT), plus samples from a second connection for scripts that couldn't run as one transaction. A lock listed here doesn't mean anything waited on it._
_A destructive change can be intentional; these are facts about what happened, not judgements._

<details><summary>Synthetic data: 8 row(s) generated in 2 table(s) before cloning</summary>

| Table | Existing rows | Generated | Problems |
|---|---|---|---|
| `public.customers` | 0 | 4 of 4 | — |
| `public.orders` | 0 | 4 of 4 | — |

</details>

<sub>crashpad 0.5.0-beta.1 · crashpad.suite/v1 · 1.7s</sub>
