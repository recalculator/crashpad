/**
 * Query coverage at each backtest case's BASELINE revision: what discovery found, what it
 * could turn into SQL or a Prisma call, and why the rest isn't tested. Reads the commits the
 * backtest harness already fetched (run scripts/backtest/run.ts first); runs no database and
 * no project code. Prisma calls counted here were reconstructed; whether Prisma's engine
 * accepted them is only known from a run (see the case reports).
 *
 *   node scripts/backtest/coverage.ts docs/backtests/*\/case.json
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { discoverQueries } from "../../src/queries/extract.ts";
import { GitSource } from "../../src/source.ts";

/** Coarse reason classes for the not-tested breakdown. */
export function reasonClass(reason: string): string {
  if (/Crashpad compiles with/.test(reason)) return "builder library version differs";
  if (/middleware/.test(reason)) return "Prisma middleware";
  if (/extension|extended/.test(reason)) return "Prisma Client extension";
  if (/PrismaClient is created with the option/.test(reason)) return "PrismaClient options";
  if (/chooses between query parts at runtime/.test(reason)) return "arguments chosen at runtime (conditional)";
  if (/spreads/.test(reason)) return "arguments spread from runtime values";
  if (/calls .*application code|isn't a query-library method|application code/.test(reason)) return "arguments built by application functions";
  if (/whole argument|only known at runtime/.test(reason)) return "whole argument only known at runtime";
  if (/model is chosen at runtime/.test(reason)) return "model chosen at runtime";
  if (/can't be reconstructed/.test(reason)) return "other argument reconstruction";
  if (/Prisma\.sql|composed at runtime/.test(reason)) return "raw SQL composed at runtime";
  return "other";
}

const rows: string[] = ["| Case (baseline) | Found | SQL resolved | Prisma calls reconstructed | Prisma calls not reconstructed | Other not tested |", "|---|---|---|---|---|---|"];
const out: Record<string, unknown> = {};
for (const casePath of process.argv.slice(2)) {
  const c = JSON.parse(fs.readFileSync(casePath, "utf8")) as { id: string; repository: string; baseline: string; queryRoot?: string };
  const repoDir = path.join(os.homedir(), ".cache", "crashpad-backtests", c.repository.replace("/", "__"));
  const d = await discoverQueries(new GitSource(repoDir, c.baseline, "baseline"), c.queryRoot ?? ".");
  const prismaUnsupported = d.unsupported.filter((u) => u.via === "prisma-model");
  const other = d.unsupported.filter((u) => u.via !== "prisma-model");
  const calls = d.prismaCalls ?? [];
  const found = d.queries.length + calls.length + d.unsupported.length;
  const byVia: Record<string, number> = {};
  for (const q of d.queries) byVia[q.via] = (byVia[q.via] ?? 0) + 1;
  const reasons: Record<string, number> = {};
  for (const u of d.unsupported) reasons[`${u.via}: ${reasonClass(u.reason)}`] = (reasons[`${u.via}: ${reasonClass(u.reason)}`] ?? 0) + 1;
  out[c.id] = { baseline: c.baseline, found, sqlResolved: d.queries.length, sqlByVia: byVia, prismaReconstructed: calls.length, prismaReconstructedInTransaction: calls.filter((x) => x.inTransactionCallback).length, prismaNotReconstructed: prismaUnsupported.length, otherNotTested: other.length, notTestedByReason: reasons, prismaSetup: d.prisma ?? null };
  rows.push(`| ${c.id} (\`${c.baseline.slice(0, 7)}\`) | ${found} | ${d.queries.length} | ${calls.length} | ${prismaUnsupported.length} | ${other.length} |`);
}
console.log(rows.join("\n"));
console.log(`\n${JSON.stringify(out, null, 2)}`);
