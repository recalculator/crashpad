/**
 * Query coverage at each backtest case's BASELINE revision: what discovery found, what it
 * could turn into SQL, and why the rest isn't tested. Reads the commits the backtest harness
 * already fetched (run scripts/backtest/run.ts first); runs no database and no project code.
 *
 *   node --experimental-strip-types scripts/backtest/coverage.ts docs/backtests/*\/case.json
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { discoverQueries } from "../../src/queries/extract.ts";
import { GitSource } from "../../src/source.ts";

const rows: string[] = ["| Case (baseline) | Found | Resolved to SQL | Prisma model calls (not tested) | Builder chains, incompatible library version | Other not tested |", "|---|---|---|---|---|---|"];
const out: Record<string, unknown> = {};
for (const casePath of process.argv.slice(2)) {
  const c = JSON.parse(fs.readFileSync(casePath, "utf8")) as { id: string; repository: string; baseline: string; queryRoot?: string };
  const repoDir = path.join(os.homedir(), ".cache", "crashpad-backtests", c.repository.replace("/", "__"));
  const d = await discoverQueries(new GitSource(repoDir, c.baseline, "baseline"), c.queryRoot ?? ".");
  const model = d.unsupported.filter((u) => u.via === "prisma-model").length;
  const version = d.unsupported.filter((u) => /Crashpad compiles with/.test(u.reason)).length;
  const other = d.unsupported.length - model - version;
  const found = d.queries.length + d.unsupported.length;
  const byVia: Record<string, number> = {};
  for (const q of d.queries) byVia[q.via] = (byVia[q.via] ?? 0) + 1;
  out[c.id] = { baseline: c.baseline, found, resolved: d.queries.length, resolvedByVia: byVia, prismaModel: model, incompatibleVersion: version, otherUnsupported: other };
  rows.push(`| ${c.id} (\`${c.baseline.slice(0, 7)}\`) | ${found} | ${d.queries.length} (${Object.entries(byVia).map(([k, v]) => `${v} ${k}`).join(", ") || "none"}) | ${model} | ${version} | ${other} |`);
}
console.log(rows.join("\n"));
console.log(`\n${JSON.stringify(out, null, 2)}`);
