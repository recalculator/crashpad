/**
 * Historical backtest harness: runs Crashpad's DATABASE area (discovered configuration,
 * discovered queries, generated data, cloned databases, differential execution, observed
 * migration effects) on pinned commits of a real public repository, and writes the raw
 * report next to the case definition.
 *
 * What it does not run: the project's own build/test commands, application startup, API,
 * permission and workflow checks. Those need the project's dependencies installed; the
 * backtests are about database changes.
 *
 * Usage: node --experimental-strip-types scripts/backtest/run.ts <case.json> [--database-url <url>]
 * Cases live in docs/backtests/<id>/case.json; the report is written to the same folder.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseConfigSchema, projectFromDatabaseConfig } from "../../src/config.ts";
import { PgServer } from "../../src/db/postgres.ts";
import { discoverNode } from "../../src/discovery/node.ts";
import { discoverQueries } from "../../src/queries/extract.ts";
import { runChecks } from "../../src/runner.ts";
import { GitSource } from "../../src/source.ts";

interface Case {
  id: string;
  repository: string;
  /** Baseline commit (full SHA). */
  baseline: string;
  /** The change under test (full SHA). */
  candidate: string;
  /** Directory discovery runs in (where package.json / schema / migrations are). */
  projectDir: string;
  /** Where application queries are searched (default: the repository root). */
  queryRoot?: string;
  /** Explicit database configuration (as a user would set it), used instead of discovery's. Recorded in the report. */
  database?: Record<string, unknown>;
}

const args = process.argv.slice(2);
const casePath = path.resolve(args[0]!);
const dbUrl = args.includes("--database-url") ? args[args.indexOf("--database-url") + 1]! : process.env.CRASHPAD_DATABASE_URL ?? "postgres://localhost:5432/postgres";
const c = JSON.parse(fs.readFileSync(casePath, "utf8")) as Case;
const cache = path.join(os.homedir(), ".cache", "crashpad-backtests");
fs.mkdirSync(cache, { recursive: true });
const repoDir = path.join(cache, c.repository.replace("/", "__"));
const git = (...a: string[]) => execFileSync("git", a, { cwd: repoDir, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 }).trim();
// Only the two pinned commits are fetched, each complete but shallow (no history, no checkout).
if (!fs.existsSync(path.join(repoDir, ".git"))) {
  fs.mkdirSync(repoDir, { recursive: true });
  git("init", "-q");
  git("remote", "add", "origin", `https://github.com/${c.repository}.git`);
}
for (const sha of [c.baseline, c.candidate]) {
  let present = true;
  try {
    git("cat-file", "-e", `${sha}^{tree}`);
    git("ls-tree", "-r", "--name-only", sha);
  } catch {
    present = false;
  }
  if (!present) execFileSync("git", ["fetch", "-q", "--depth=1", "origin", sha], { cwd: repoDir, stdio: "inherit" });
}
const started = Date.now();
// Crashpad's own revision, captured before any of its code runs.
const self = path.resolve(import.meta.dirname, "../..");
const crashpadCommit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: self, encoding: "utf8" }).trim();
const crashpadDirty = execFileSync("git", ["status", "--porcelain", "--", "src", "scripts"], { cwd: self, encoding: "utf8" }).trim() !== "";
const log = (m: string) => process.stderr.write(`[${((Date.now() - started) / 1000).toFixed(1)}s] ${m}\n`);
const base = new GitSource(repoDir, c.baseline, `baseline ${c.baseline.slice(0, 12)}`);
const cand = new GitSource(repoDir, c.candidate, `candidate ${c.candidate.slice(0, 12)}`);
log("discovering the database configuration");
const discovered = await discoverNode(cand, c.projectDir);
const dbLayer = c.database ?? (discovered.layer as Record<string, unknown>).database;
if (c.database) log(`using the explicit database configuration from the case: ${JSON.stringify(c.database)}`);
if (!dbLayer) {
  const out = { case: c, outcome: "unsupported", reason: "Crashpad's discovery found no supported migration directory", discovery: discovered };
  fs.writeFileSync(path.join(path.dirname(casePath), "report.json"), `${JSON.stringify(out, null, 2)}\n`);
  console.log(JSON.stringify({ outcome: out.outcome, reason: out.reason }));
  process.exit(0);
}
const dbConfig = DatabaseConfigSchema.parse(dbLayer);
log(`database configuration: ${JSON.stringify(dbLayer)}`);
log("discovering application queries (baseline and candidate)");
const queries = { base: await discoverQueries(base, c.queryRoot ?? "."), candidate: await discoverQueries(cand, c.queryRoot ?? ".") };
log(`queries: ${queries.base.queries.length} resolved, ${queries.base.unsupported.length} not resolvable, ${queries.base.filesScanned} files scanned at baseline`);
const server = new PgServer(dbUrl);
const result = await runChecks({
  projectDir: c.projectDir,
  base: { ref: c.baseline, commit: c.baseline, source: base },
  candidate: { label: c.candidate.slice(0, 12), commit: c.candidate, source: cand },
  server,
  loadProject: (src, dir) => projectFromDatabaseConfig(src, dir, dbConfig, "(discovered)"),
  queries,
  log,
  // Verification only: keep the baseline and candidate databases for direct inspection.
  ...(process.env.CRASHPAD_KEEP_DATABASES === "1" ? { keepDatabases: true } : {}),
});
const r = result.report;
const out = {
  case: c,
  crashpad: {
    version: r.tool.version,
    commit: crashpadCommit,
    // Uncommitted changes to Crashpad's source make the commit above an incomplete description.
    dirty: crashpadDirty,
  },
  postgres: r.database.serverVersionNum,
  ranAt: new Date().toISOString(),
  durationMs: Date.now() - started,
  exitCode: r.exitCode,
  headline: r.headline,
  discoveryFacts: discovered.facts,
  report: r,
};
fs.writeFileSync(path.join(path.dirname(casePath), "report.json"), `${JSON.stringify(out, null, 2)}\n`);
console.log(JSON.stringify({ exitCode: r.exitCode, headline: r.headline, newMigrations: r.migrations.new.map((m) => ({ file: m.file, status: m.status, error: m.error?.message })), problems: r.problems, queries: r.queries?.coverage, data: r.data && { rows: r.data.rowsInserted, failedTables: r.data.tables.filter((t) => t.inserted === 0).map((t) => t.table) } }, null, 2));
