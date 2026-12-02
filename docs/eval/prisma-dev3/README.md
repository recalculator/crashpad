# Development set 3: the held-out evaluation 2 repositories after the compatibility pass

Held-out evaluation 2 (`../prisma-heldout-2/`, frozen at `1aa2653`, run at `0e21c68`) stays exactly as recorded. Its four repositories have now been examined, so these are **development** results, not held-out evidence.

- **Code:** `57f0db3`, with the four fixes `5f0f193`, `c6841c3`, `42f08be` and `0ab32a9`, plus the baseline-incompatibility reporting in `ea2f70d`.
- **Cases and budgets:** the same as held-out evaluation 2: unchanged (with fidelity, 40 calls, seed 20261202), breaking-rename, breaking-required and 3 controls; 20 minutes per case.
- **Attempt 1:** all four repositories.
- **Attempt 2:** comp's unchanged case only, as an infrastructure rerun. In attempt 1 the machine slept for 4,590 s during that case (system log: Maintenance Sleep, 17:49 to 19:05), so its 20-minute timeout fired only on wake, at 5,447 s. Attempt 2 ran with sleep prevented and finished in 440 s.

## Before and after

| | Held-out 2 (frozen `1aa2653`) | Development set 3 (`57f0db3`) |
|---|---|---|
| **ghostfolio** discovered / reconstructed | 1 / 1 | **157 / 136** |
| ghostfolio ran on baseline / compared | 0 / 0 (schema had two client generators) | **83 / 83**, all the same unchanged |
| ghostfolio fidelity (own client) | — | **40/40** |
| ghostfolio breaking-rename | nothing compared | **12 of 12** calls using `"SymbolProfile"."assetClass"` flagged, none outside |
| **workout-cool** discovered / reconstructed | 214 / 207 | 214 / 207 |
| workout-cool inputs couldn't be chosen | 20 (4 rejected: `hasSome: [ [] ]`) | **16** (none rejected) |
| workout-cool compared | 155 | **159**, all the same unchanged |
| workout-cool failed at baseline | 32, 19 of them unexplained P2022 | 32: **19 named** as a schema/migration disagreement (`user.onboardingPreferences`, declared in `prisma/schema.prisma`), plus 9 unique and 4 foreign key from synthetic inputs |
| workout-cool fidelity | 40/40 | 40/40 |
| **comp** target | `apps/api` (the first schema by name; no migrations) | **`packages/db`** (the only one of 5 schemas whose package has migrations) |
| comp discovered / compared | 0 / 0 | 0 / 0: discovery stops at its **4,000-file limit** (comp has 5,692 code files), and the report says so |
| **inbox-zero** discovered / reconstructed / compared | 1,392 / 0 / 0 | 1,392 / 0 / 0: unchanged; its runtime callback extension stays unsupported |
| **Compared, all four** | **155** (1 repository) | **242** (2 repositories) |

Neither the unchanged nor the synthetic cases produced a false positive. The controls behave as in held-out 2:
- workout-cool's three fail on the repository's migration-history problems;
- inbox-zero's 7d552e7 hits the history rule;
- ghostfolio's three compare 82–83 calls each and flag nothing.

## Still unsupported (documented, not bypassed)

- **inbox-zero:** a callback-form extension whose scope is built at runtime blocks every call. Crashpad doesn't assume what it does.
- **comp:** the discovery traversal limit of 4,000 files. The report shows "query discovery stopped early". The "no model call was recognized" notice doesn't say that the limit is the likely reason.
- **Arguments:**
  - whole runtime `where`/`data`/`cursor` objects that no direct caller fixes (ghostfolio 41, workout-cool 12);
  - `this.<field>` arguments (ghostfolio 12);
  - spreads of runtime objects.
- **Breaking-required with no insert:** in ghostfolio and workout-cool, no insert into the probe table ran, so that case tested nothing.
