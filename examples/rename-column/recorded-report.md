<!-- Recorded by examples/rename-column/record.sh with crashpad 0.5.0-beta.1 at commit b35fc21; exit code 1. -->
## Crashpad check

❌ **Crashpad: 1 of 3 check(s) broke (partial coverage; see Coverage)** (exit 1)

Project commands (the project's own build/typecheck/test scripts, reported separately; they are not Crashpad checks): none found.

Baseline `main` (2d291ca94bcb) → candidate `change` (c29308c8361d). Configuration: discovered.

### Coverage

| Area | Status | What ran | Not covered |
|---|---|---|---|
| Database compatibility | ✅ complete | baseline database built (1 baseline migration(s)); 1 new migration(s) applied to the candidate; migration history validated; synthetic data generated in the baseline before cloning: 8 row(s) across 2 table(s); 2 application queries found in source and compared on both databases (1 same, 1 different) | — |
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
| Database compatibility | `database:query:pg:src/orders.js:4:3` | ❌ regression | 1 row(s) | undefined_column: column c.full_name does not exist | `src/orders.js:4` |

### Details

#### ❌ `database:query:pg:src/orders.js:4:3`: Read query at src/orders.js:4

Works on the baseline schema, fails after the migration: undefined_column (42703): column c.full_name does not exist

<details><summary>SQL (pg)</summary>

```
SELECT o.id, o.total_cents, c.full_name
       FROM orders o
       JOIN customers c ON c.id = o.customer_id
      WHERE c.id = $1
      ORDER BY o.placed_at DESC
```
</details>

<details><summary>inputs</summary>

```
$1 = "1" (sampled-from-data: customers.id)
```
</details>

### Application queries

| Found in source | Compared on both databases | Same | Different | New, ran on migrated only | Didn't run at baseline | Inconclusive | Not tested (unsupported) |
|---|---|---|---|---|---|---|---|
| 2 | 2 | 1 | 1 | 0 | 0 | 0 | 0 |

Database clients recognized: `node-postgres client (src/db.js:3)`.

<details><summary>1 file(s) or folder(s) excluded from discovery</summary>

- `db/migrations/`: migrations (applied as migrations, not application queries)

</details>

_Results come from synthetic data and synthetic inputs; a passing query is evidence for those inputs, not for every production value._
_Only queries Crashpad could resolve statically were run. Queries built at runtime, Prisma model calls and unrecognized clients are listed as not tested._
_Builder queries were compiled with Crashpad's bundled library versions, which may differ slightly from the project's installed versions._
_Performance, query plans and production data volumes are not evaluated._

### Migration effects (observed in the disposable database)

- column public.customers.full_name (text) removed: 3 non-null value(s) lost
- column public.customers.display_name (text) added
- column public.orders.currency (text) added
- locks observed: AccessExclusiveLock on public.orders (db/migrations/002_split_name.sql); AccessExclusiveLock on public.customers (db/migrations/002_split_name.sql)
- duration: db/migrations/002_split_name.sql 14 ms

Statement warnings (from the SQL itself, not observed):

- `db/migrations/002_split_name.sql:2`: renames column full_name to display_name: queries using the old name fail until the application changes

_Measured on a small disposable database with synthetic rows; durations and locks don't predict production timing or downtime._
_Locks are the table locks the migration's transaction held when it finished (PostgreSQL keeps them until COMMIT), plus samples from a second connection for scripts that couldn't run as one transaction. A lock listed here doesn't mean anything waited on it._
_A destructive change can be intentional; these are facts about what happened, not judgements._

<details><summary>Synthetic data: 8 row(s) generated in 2 table(s) before cloning</summary>

| Table | Existing rows | Generated | Problems |
|---|---|---|---|
| `public.customers` | 0 | 4 of 4 | — |
| `public.orders` | 0 | 4 of 4 | — |

</details>

<details><summary>2 passing check(s)</summary>

| Area | Check | Candidate |
|---|---|---|
| Database compatibility | `database:migration:db/migrations/002_split_name.sql` | applied |
| Database compatibility | `database:query:pg:src/orders.js:14:3` | 2 row(s) |

</details>

<sub>crashpad 0.5.0-beta.1 · crashpad.suite/v1 · 1.5s</sub>
