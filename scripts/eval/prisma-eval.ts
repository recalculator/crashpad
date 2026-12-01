/**
 * Prisma model-call evaluation, development procedure v2 (after held-out attempt 1).
 * The held-out procedure of attempt 1 stays in prisma-heldout.ts, unchanged.
 *
 *   node scripts/eval/prisma-eval.ts <protocol.json> [--attempt N] [--database-url <url>] [--only owner/name]
 *
 * For each repository at its pinned revision R:
 *  1. Configuration from Crashpad's own discovery (prisma.config.ts read statically, package
 *     layouts), in the repository's Prisma package. A protocol may give an explicit
 *     database configuration for a repository (as a user would set it); the case records it.
 *  2. Static coverage at R: Prisma model call sites discovered, arguments reconstructed, and
 *     why the rest weren't, by reason.
 *  3. Controls: the 5 most recent first-parent commits at or before R that add a migration
 *     folder, each against its first parent.
 *  4. Synthetic changes on top of R, built mechanically from the schema (never from reading
 *     application code). The probe model is the one with the most reconstructed calls:
 *     - unchanged: a commit with R's exact tree (nothing changes; any difference is noise);
 *     - additive: a nullable column added to the probe table;
 *     - breaking-rename: the probe table's first plain scalar column renamed;
 *     - breaking-required: a NOT NULL column without a default added to the probe table.
 *  5. Each case runs through scripts/backtest/run.ts. Its full log is kept (run.log), as is
 *     every report; an existing report is never overwritten (a new attempt number is used).
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { discoverNode } from "../../src/discovery/node.ts";
import { prismaFiles, prismaSetup } from "../../src/prisma/project.ts";
import { prismaTargets } from "../../src/prisma/targets.ts";
import { discoverQueries } from "../../src/queries/extract.ts";
import { GitSource } from "../../src/source.ts";
import { reasonClass } from "./reasons.ts";

interface Protocol {
  name: string;
  out: string;
  repositories: { repository: string; revision: string; projectDir?: string; database?: Record<string, unknown>; databaseWhy?: string }[];
  controls: number;
  fidelity: { sample: number; seed: number };
  /** Case kinds to run (default: all); "control" for controls. */
  cases?: string[];
  /** Runtime budgets, minutes. A case over its budget is stopped and reported as timed out; a repository over its budget runs no further cases. */
  budget?: { caseMinutes: number; repositoryMinutes: number };
}

const args = process.argv.slice(2);
const proto = JSON.parse(fs.readFileSync(path.resolve(args[0]!), "utf8")) as Protocol;
const only = args.includes("--only") ? args[args.indexOf("--only") + 1] : null;
// --cases unchanged,additive: run only these case kinds (controls are "control").
const onlyCases = args.includes("--cases") ? new Set(args[args.indexOf("--cases") + 1]!.split(",")) : proto.cases ? new Set(proto.cases) : null;
let repoStarted = Date.now();
const dbArgs = args.includes("--database-url") ? ["--database-url", args[args.indexOf("--database-url") + 1]!] : [];
const self = path.resolve(import.meta.dirname, "../..");
const attempt = args.includes("--attempt") ? Number(args[args.indexOf("--attempt") + 1]) : 1;
const outRoot = path.join(self, proto.out, `attempt-${attempt}`);
const cache = path.join(os.homedir(), ".cache", "crashpad-backtests");
fs.mkdirSync(outRoot, { recursive: true });

const FIXED = { GIT_AUTHOR_NAME: "Crashpad evaluation", GIT_AUTHOR_EMAIL: "eval@crashpad.invalid", GIT_COMMITTER_NAME: "Crashpad evaluation", GIT_COMMITTER_EMAIL: "eval@crashpad.invalid", GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z" };

function gitIn(dir: string, a: string[], env: Record<string, string> = {}, input?: string): string {
  const r = spawnSync("git", a, { cwd: dir, encoding: "utf8", maxBuffer: 512 * 1024 * 1024, env: { ...process.env, ...env }, ...(input !== undefined ? { input } : {}) });
  if (r.status !== 0) throw new Error(`git ${a.join(" ")} failed: ${r.stderr}`);
  return r.stdout.trim();
}

function commitFiles(repoDir: string, parent: string, files: Record<string, string>, message: string): string {
  const index = path.join(os.tmpdir(), `crashpad-eval-index-${process.pid}`);
  try {
    const env = { GIT_INDEX_FILE: index };
    gitIn(repoDir, ["read-tree", parent], env);
    for (const [p, content] of Object.entries(files)) {
      const blob = gitIn(repoDir, ["hash-object", "-w", "--stdin"], {}, content);
      gitIn(repoDir, ["update-index", "--add", "--cacheinfo", `100644,${blob},${p}`], env);
    }
    const tree = gitIn(repoDir, ["write-tree"], env);
    return gitIn(repoDir, ["commit-tree", tree, "-p", parent, "-m", message], FIXED);
  } finally {
    fs.rmSync(index, { force: true });
  }
}

interface ModelInfo { name: string; table: string; schema: string; column: string | null }

function modelFromSchema(text: string, name: string): ModelInfo | null {
  const block = new RegExp(`^model\\s+${name}\\s*\\{([\\s\\S]*?)^\\}`, "m").exec(text)?.[1];
  if (!block) return null;
  const models = new Set([...text.matchAll(/^model\s+(\w+)/gm)].map((m) => m[1]!));
  const enums = new Set([...text.matchAll(/^enum\s+(\w+)/gm)].map((m) => m[1]!));
  const table = /@@map\(\s*"([^"]+)"\s*\)/.exec(block)?.[1] ?? name;
  const dbSchema = /@@schema\(\s*"([^"]+)"\s*\)/.exec(block)?.[1] ?? "public";
  const fks = new Set([...block.matchAll(/fields:\s*\[([^\]]*)\]/g)].flatMap((m) => m[1]!.split(",").map((x) => x.trim())));
  let column: string | null = null;
  for (const raw of block.split("\n")) {
    const line = raw.replace(/\/\/.*$/, "").trim();
    const m = /^(\w+)\s+(\w+)(\[\])?(\?)?(.*)$/.exec(line);
    if (!m || line.startsWith("@@") || column) continue;
    const [, field, type, list, , rest] = m as unknown as [string, string, string, string | undefined, string | undefined, string];
    if (models.has(type) || list || /@id\b/.test(rest) || fks.has(field) || /@relation/.test(rest) || /Unsupported/.test(type)) continue;
    if (!enums.has(type) && !["String", "Int", "BigInt", "Float", "Decimal", "Boolean", "DateTime", "Json", "Bytes"].includes(type)) continue;
    column = /@map\(\s*"([^"]+)"\s*\)/.exec(rest)?.[1] ?? field;
  }
  return { name, table, schema: dbSchema, column };
}

async function schemaText(src: GitSource, sc: string): Promise<string> {
  const one = await src.readFile(sc);
  if (one !== null) return one;
  const files = await prismaFiles(src, sc);
  return (await Promise.all(files.map((f) => src.readFile(`${sc}/${f}`)))).join("\n");
}

const q = (s: string) => `"${s.replace(/"/g, '""')}"`;
const joinP = (d: string, n: string) => (d === "." || d === "" ? n : `${d}/${n}`);

function runCase(dir: string, def: Record<string, unknown>, env: Record<string, string> = {}): void {
  if (onlyCases && !onlyCases.has(String(def.kind))) return;
  fs.mkdirSync(dir, { recursive: true });
  if (proto.budget && Date.now() - repoStarted > proto.budget.repositoryMinutes * 60_000) {
    fs.writeFileSync(path.join(dir, "case.json"), `${JSON.stringify(def, null, 2)}\n`);
    fs.writeFileSync(path.join(dir, "NOT-RUN.txt"), `repository budget of ${proto.budget.repositoryMinutes} minutes used up before this case\n`);
    process.stderr.write(`  ${def.id}: not run (repository budget used up)\n`);
    return;
  }
  fs.writeFileSync(path.join(dir, "case.json"), `${JSON.stringify(def, null, 2)}\n`);
  if (fs.existsSync(path.join(dir, "report.json"))) {
    process.stderr.write(`  ${def.id}: report exists, not rerun\n`);
    return;
  }
  process.stderr.write(`  ${def.id}: running\n`);
  const started = Date.now();
  const r = spawnSync(process.execPath, [path.join(self, "scripts/backtest/run.ts"), path.join(dir, "case.json"), ...dbArgs], { cwd: self, encoding: "utf8", maxBuffer: 256 * 1024 * 1024, env: { ...process.env, ...env }, ...(proto.budget ? { timeout: proto.budget.caseMinutes * 60_000, killSignal: "SIGKILL" as const } : {}) });
  if (r.error && (r.error as NodeJS.ErrnoException).code === "ETIMEDOUT") fs.writeFileSync(path.join(dir, "TIMED-OUT.txt"), `stopped after the case budget of ${proto.budget!.caseMinutes} minutes\n`);
  // Logs are committed with the results: the local home directory is replaced by ~.
  const redact = (t: string) => t.split(os.homedir()).join("~");
  fs.writeFileSync(path.join(dir, "run.log"), redact(`exit ${r.status} after ${((Date.now() - started) / 1000).toFixed(0)} s\n\n${r.stderr ?? ""}`));
  if (r.stdout) fs.writeFileSync(path.join(dir, "stdout.json"), redact(r.stdout));
  if (r.status !== 0 && r.status !== 1 && r.status !== 2) fs.writeFileSync(path.join(dir, "harness-error.txt"), redact(`exit ${r.status}\n\n${(r.stderr ?? "").slice(-20000)}`));
}

for (const repo of proto.repositories) {
  const { repository, revision } = repo;
  if (only && only !== repository) continue;
  const slug = repository.replace("/", "__");
  const repoDir = path.join(cache, slug);
  const outDir = path.join(outRoot, slug);
  fs.mkdirSync(outDir, { recursive: true });
  process.stderr.write(`== ${repository} @ ${revision.slice(0, 12)}\n`);
  repoStarted = Date.now();
  if (!fs.existsSync(path.join(repoDir, ".git"))) spawnSync("git", ["clone", "--quiet", "--no-checkout", `https://github.com/${repository}.git`, repoDir], { stdio: "inherit" });
  try {
    gitIn(repoDir, ["cat-file", "-e", `${revision}^{commit}`]);
  } catch {
    spawnSync("git", ["fetch", "-q", "origin", revision], { cwd: repoDir, stdio: "inherit" });
  }
  if (gitIn(repoDir, ["rev-parse", "--is-shallow-repository"]) === "true") spawnSync("git", ["fetch", "-q", "--unshallow", "origin"], { cwd: repoDir, stdio: "inherit" });
  const src = new GitSource(repoDir, revision, `revision ${revision.slice(0, 12)}`);

  // 1. Configuration: the schema/package target, enumerated (never the first schema by name).
  const setup = await prismaSetup(src, ".");
  const d = await discoverQueries(src, ".");
  const choice = await prismaTargets(src, d.prismaCalls ?? []);
  // An explicit database configuration with a single schema uses that schema's package.
  const single = repo.database && choice.candidates.length === 1 ? choice.candidates[0]! : null;
  const schemaPath = repo.projectDir ? (choice.candidates.find((c) => c.packageDir === repo.projectDir)?.schema ?? null) : (choice.target ?? single)?.schema ?? null;
  const projectDir = repo.projectDir ?? (choice.target ?? single)?.packageDir ?? null;
  const node = projectDir !== null ? await discoverNode(src, projectDir) : null;
  const discovered = node ? ((node.layer as Record<string, unknown>).database as Record<string, unknown> | undefined) : undefined;
  const database = repo.database ?? discovered ?? null;
  const config = { repository, revision, projectDir, schema: schemaPath, target: choice.target ? { schema: choice.target.schema, packageDir: choice.target.packageDir, why: choice.why } : null, targetProblem: choice.target ? null : choice.problem, candidates: choice.candidates, prismaVersions: setup.versions, discovered: discovered ?? null, discoveryGaps: node ? node.missing.filter((m) => m.area === "database").map((m) => m.message) : [], explicit: repo.database ? { database: repo.database, why: repo.databaseWhy ?? null } : null, used: database };
  fs.writeFileSync(path.join(outDir, "config.json"), `${JSON.stringify(config, null, 2)}\n`);

  // 2. Static coverage.
  const calls = d.prismaCalls ?? [];
  const byModel = new Map<string, number>();
  for (const c of calls) byModel.set(c.model, (byModel.get(c.model) ?? 0) + 1);
  const reasons: Record<string, number> = {};
  for (const u of d.unsupported) reasons[`${u.via}: ${reasonClass(u.reason)}`] = (reasons[`${u.via}: ${reasonClass(u.reason)}`] ?? 0) + 1;
  fs.writeFileSync(path.join(outDir, "static-coverage.json"), `${JSON.stringify({ revision, prismaSitesFound: calls.length + d.unsupported.filter((u) => u.via === "prisma-model").length, prismaReconstructed: calls.length, prismaNotReconstructed: d.unsupported.filter((u) => u.via === "prisma-model").length, sqlResolved: d.queries.length, otherNotTested: d.unsupported.filter((u) => u.via !== "prisma-model").length, notTestedByReason: reasons, callsByModel: Object.fromEntries([...byModel].sort((a, b) => b[1] - a[1])), prismaSetup: d.prisma ?? setup, clients: d.clients }, null, 2)}\n`);
  if (projectDir === null || !database || typeof database.migrations !== "string") {
    process.stderr.write(`  no target: ${choice.target ? "no migrations configuration" : choice.problem}; static coverage only\n`);
    continue;
  }
  const migrations = joinP(projectDir, database.migrations as string);
  const caseBase = { repository, projectDir, ...(repo.database ? { database: repo.database } : {}) };

  // 3. Controls.
  const log = gitIn(repoDir, ["log", "--first-parent", "--diff-filter=A", "--format=%H", revision, "--", `${migrations}/*/migration.sql`]).split("\n").filter(Boolean);
  for (const sha of log.slice(0, proto.controls)) {
    let parent: string;
    try {
      parent = gitIn(repoDir, ["rev-parse", `${sha}^1`]);
    } catch {
      continue;
    }
    runCase(path.join(outDir, `control-${sha.slice(0, 7)}`), { id: `${slug}-control-${sha.slice(0, 7)}`, kind: "control", baseline: parent, candidate: sha, ...caseBase, selectedBy: `most recent first-parent commits at or before ${revision.slice(0, 12)} that add a migration.sql` });
  }

  // 4. Synthetic changes.
  const topProp = [...byModel].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0];
  const text = schemaPath ? await schemaText(src, schemaPath) : "";
  const modelName = topProp ? [...text.matchAll(/^model\s+(\w+)/gm)].map((m) => m[1]!).find((n) => n.charAt(0).toLowerCase() + n.slice(1) === topProp) : undefined;
  const probe = modelName ? modelFromSchema(text, modelName) : null;
  fs.writeFileSync(path.join(outDir, "probe.json"), `${JSON.stringify({ rule: "model with the most reconstructed calls at the revision (ties: alphabetical); first plain scalar column in declaration order", topProp: topProp ?? null, probe }, null, 2)}\n`);
  const unchanged = commitFiles(repoDir, revision, {}, "Crashpad evaluation: unchanged");
  runCase(path.join(outDir, "unchanged"), { id: `${slug}-unchanged`, kind: "unchanged", baseline: revision, candidate: unchanged, ...caseBase, synthetic: { sql: null, expect: "every compared call the same: nothing changed" } }, { CRASHPAD_PRISMA_FIDELITY: `${proto.fidelity.sample}:${proto.fidelity.seed}` });
  if (!probe) continue;
  const t = `${q(probe.schema)}.${q(probe.table)}`;
  const mig = (kind: string, sql: string) => ({ [`${migrations}/99990101000000_crashpad_${kind.replace(/-/g, "_")}/migration.sql`]: `-- Crashpad evaluation (${kind}); not part of the project.\n${sql}\n` });
  const synthetic: { kind: string; sql: string; expect: string }[] = [
    { kind: "additive", sql: `ALTER TABLE ${t} ADD COLUMN "crashpad_probe" TEXT;`, expect: "no regression or changed result from the migration" },
    ...(probe.column ? [{ kind: "breaking-rename", sql: `ALTER TABLE ${t} RENAME COLUMN ${q(probe.column)} TO ${q(`${probe.column}_crashpad_renamed`)};`, expect: `calls that read or write ${probe.table}.${probe.column} with the baseline client fail after the migration` }] : []),
    { kind: "breaking-required", sql: `ALTER TABLE ${t} ADD COLUMN "crashpad_required" TEXT NOT NULL DEFAULT 'x';\nALTER TABLE ${t} ALTER COLUMN "crashpad_required" DROP DEFAULT;`, expect: `creates on ${probe.table} with the baseline client fail after the migration` },
  ];
  for (const s of synthetic) {
    const sha = commitFiles(repoDir, revision, mig(s.kind, s.sql), `Crashpad evaluation: ${s.kind}`);
    runCase(path.join(outDir, s.kind), { id: `${slug}-${s.kind}`, kind: s.kind, baseline: revision, candidate: sha, ...caseBase, synthetic: { model: probe.name, table: probe.table, column: probe.column, sql: s.sql, expect: s.expect } });
  }
}
process.stderr.write("done\n");
