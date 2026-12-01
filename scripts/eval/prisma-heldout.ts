/**
 * Prisma model-call evaluation, following docs/plans/prisma-model-coverage.md. The procedure
 * is fixed in this file and in the protocol JSON; it is committed before any held-out run.
 *
 *   node scripts/eval/prisma-heldout.ts <protocol.json> [--attempt N] [--database-url <url>] [--only owner/name]
 *
 * For each repository at its pinned revision R:
 *  1. Eligibility, from the schema's datasource block and the migrations folder listing only:
 *     a Prisma schema with a PostgreSQL datasource and at least one migration.sql. Ineligible
 *     repositories are recorded as dropped, never replaced.
 *  2. Static coverage at R: every Prisma model call site discovery finds in non-test source.
 *  3. Controls: the 5 most recent first-parent commits at or before R that add a migration.sql
 *     to that folder, each run against its first parent. Chosen by date, not content.
 *  4. Synthetic changes on top of R, built mechanically from the schema (never from reading
 *     application code): the "probe" model is the one with the most reconstructed calls at R;
 *     - known-good: a nullable column added to its table;
 *     - breaking-rename: its first plain scalar column (declaration order; not @id, not a
 *       foreign key, not a list) renamed;
 *     - breaking-required: a NOT NULL column without a default added (existing rows filled first).
 *  5. Each case runs through scripts/backtest/run.ts (the same code path as the backtests), with
 *     the fidelity sample enabled on the known-good case.
 * Every report is written under the protocol's output folder as it comes out.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { prismaSetup } from "../../src/prisma/project.ts";
import { discoverQueries } from "../../src/queries/extract.ts";
import { GitSource } from "../../src/source.ts";

interface Protocol {
  name: string;
  /** Output folder, relative to the repository root. */
  out: string;
  repositories: { repository: string; revision: string }[];
  controls: number;
  fidelity: { sample: number; seed: number };
}

const args = process.argv.slice(2);
const protoPath = path.resolve(args[0]!);
const proto = JSON.parse(fs.readFileSync(protoPath, "utf8")) as Protocol;
const only = args.includes("--only") ? args[args.indexOf("--only") + 1] : null;
const dbArgs = args.includes("--database-url") ? ["--database-url", args[args.indexOf("--database-url") + 1]!] : [];
const self = path.resolve(import.meta.dirname, "../..");
// Every attempt is kept in its own folder; an existing report is never overwritten.
const attempt = args.includes("--attempt") ? Number(args[args.indexOf("--attempt") + 1]) : 1;
const outRoot = path.join(self, proto.out, `attempt-${attempt}`);
const cache = path.join(os.homedir(), ".cache", "crashpad-backtests");
fs.mkdirSync(outRoot, { recursive: true });

const FIXED = { GIT_AUTHOR_NAME: "Crashpad evaluation", GIT_AUTHOR_EMAIL: "eval@crashpad.invalid", GIT_COMMITTER_NAME: "Crashpad evaluation", GIT_COMMITTER_EMAIL: "eval@crashpad.invalid", GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z" };

function gitIn(dir: string, a: string[], env: Record<string, string> = {}, input?: string): string {
  return execFileSync("git", a, { cwd: dir, encoding: "utf8", maxBuffer: 512 * 1024 * 1024, env: { ...process.env, ...env }, ...(input !== undefined ? { input } : {}) }).trim();
}

/** A commit on top of `parent` that adds files; deterministic (fixed author, dates and message). */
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

interface ModelInfo { name: string; table: string; schema: string; column: string | null; fields: string[] }

/** The model's table and its first plain scalar column, read from schema text. */
function modelFromSchema(text: string, name: string): ModelInfo | null {
  const block = new RegExp(`^model\\s+${name}\\s*\\{([\\s\\S]*?)^\\}`, "m").exec(text)?.[1];
  if (!block) return null;
  const models = new Set([...text.matchAll(/^model\s+(\w+)/gm)].map((m) => m[1]!));
  const enums = new Set([...text.matchAll(/^enum\s+(\w+)/gm)].map((m) => m[1]!));
  const table = /@@map\(\s*"([^"]+)"\s*\)/.exec(block)?.[1] ?? name;
  const dbSchema = /@@schema\(\s*"([^"]+)"\s*\)/.exec(block)?.[1] ?? "public";
  const fks = new Set([...block.matchAll(/fields:\s*\[([^\]]*)\]/g)].flatMap((m) => m[1]!.split(",").map((x) => x.trim())));
  const fields: string[] = [];
  let column: string | null = null;
  for (const raw of block.split("\n")) {
    const line = raw.replace(/\/\/.*$/, "").trim();
    const m = /^(\w+)\s+(\w+)(\[\])?(\?)?(.*)$/.exec(line);
    if (!m || line.startsWith("@@")) continue;
    const [, field, type, list, , rest] = m as unknown as [string, string, string, string | undefined, string | undefined, string];
    fields.push(field);
    if (column) continue;
    if (models.has(type) || list || /@id\b/.test(rest) || fks.has(field) || /@relation/.test(rest) || /Unsupported/.test(type)) continue;
    if (!enums.has(type) && !["String", "Int", "BigInt", "Float", "Decimal", "Boolean", "DateTime", "Json", "Bytes"].includes(type)) continue;
    column = /@map\(\s*"([^"]+)"\s*\)/.exec(rest)?.[1] ?? field;
  }
  return { name, table, schema: dbSchema, column, fields };
}

async function schemaText(src: GitSource, sc: string): Promise<string> {
  const one = await src.readFile(sc);
  if (one !== null) return one;
  const files = ((await src.listFiles(sc)) ?? []).filter((f) => f.endsWith(".prisma"));
  return (await Promise.all(files.map((f) => src.readFile(`${sc}/${f}`)))).join("\n");
}

const q = (s: string) => `"${s.replace(/"/g, '""')}"`;

function runCase(dir: string, def: Record<string, unknown>, env: Record<string, string> = {}): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "case.json"), `${JSON.stringify(def, null, 2)}\n`);
  if (fs.existsSync(path.join(dir, "report.json"))) {
    process.stderr.write(`  ${def.id}: report exists, not rerun\n`);
    return;
  }
  process.stderr.write(`  ${def.id}: running\n`);
  try {
    const out = execFileSync(process.execPath, [path.join(self, "scripts/backtest/run.ts"), path.join(dir, "case.json"), ...dbArgs], { cwd: self, encoding: "utf8", maxBuffer: 256 * 1024 * 1024, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    fs.writeFileSync(path.join(dir, "stdout.json"), out);
  } catch (e) {
    const err = e as { stdout?: string; stderr?: string; message: string };
    fs.writeFileSync(path.join(dir, "harness-error.txt"), `${err.message}\n\n${err.stderr ?? ""}`.slice(-20000));
  }
}

for (const { repository, revision } of proto.repositories) {
  if (only && only !== repository) continue;
  const slug = repository.replace("/", "__");
  const repoDir = path.join(cache, slug);
  const outDir = path.join(outRoot, slug);
  fs.mkdirSync(outDir, { recursive: true });
  process.stderr.write(`== ${repository} @ ${revision.slice(0, 12)}\n`);
  if (!fs.existsSync(path.join(repoDir, ".git"))) execFileSync("git", ["clone", "--quiet", "--no-checkout", `https://github.com/${repository}.git`, repoDir], { stdio: "inherit" });
  try {
    gitIn(repoDir, ["cat-file", "-e", `${revision}^{commit}`]);
  } catch {
    execFileSync("git", ["fetch", "-q", "origin", revision], { cwd: repoDir, stdio: "inherit" });
  }
  // Controls need history: a shallow cache (from the backtest harness) is completed first.
  if (gitIn(repoDir, ["rev-parse", "--is-shallow-repository"]) === "true") execFileSync("git", ["fetch", "-q", "--unshallow", "origin"], { cwd: repoDir, stdio: "inherit" });
  const src = new GitSource(repoDir, revision, `revision ${revision.slice(0, 12)}`);

  // 1. Eligibility (schema datasource block + migrations listing).
  const setup = await prismaSetup(src, ".");
  const candidates: { schema: string; migrations: string; count: number; provider: string | null }[] = [];
  for (const sc of setup.schemas ?? []) {
    const text = await schemaText(src, sc);
    const provider = /datasource\s+\w+\s*\{[^}]*provider\s*=\s*"([^"]+)"/s.exec(text)?.[1] ?? null;
    // Beside schema.prisma, or beside the folder of a multi-file schema.
    const migDir = `${path.posix.dirname(sc)}/migrations`;
    const dirs = (await src.listDirs(migDir)) ?? [];
    let count = 0;
    for (const d of dirs) if ((await src.listFiles(`${migDir}/${d}`))?.includes("migration.sql")) count++;
    candidates.push({ schema: sc, migrations: migDir, count, provider });
  }
  const eligible = candidates.filter((c) => (c.provider === "postgresql" || c.provider === "postgres") && c.count > 0).sort((a, b) => b.count - a.count || a.schema.localeCompare(b.schema));
  const eligibility = { repository, revision, schemasFound: candidates, eligible: eligible.length > 0, chosen: eligible[0] ?? null, rule: "a Prisma schema with a PostgreSQL datasource and at least one migrations/<name>/migration.sql; with several, the one with the most migrations" };
  fs.writeFileSync(path.join(outDir, "eligibility.json"), `${JSON.stringify(eligibility, null, 2)}\n`);
  if (!eligible[0]) {
    process.stderr.write("  dropped: not eligible\n");
    continue;
  }
  const chosen = eligible[0];
  const schemaDir = path.posix.dirname(chosen.schema);
  const projectDir = path.posix.basename(schemaDir) === "prisma" ? path.posix.dirname(schemaDir) : schemaDir;

  // 2. Static coverage at R.
  const d = await discoverQueries(src, ".");
  const calls = d.prismaCalls ?? [];
  const byModel = new Map<string, number>();
  for (const c of calls) byModel.set(c.model, (byModel.get(c.model) ?? 0) + 1);
  const reasons: Record<string, number> = {};
  for (const u of d.unsupported) reasons[`${u.via}: ${u.reason.replace(/\(.*$/, "").replace(/: .*$/, "").slice(0, 120)}`] = (reasons[`${u.via}: ${u.reason.replace(/\(.*$/, "").replace(/: .*$/, "").slice(0, 120)}`] ?? 0) + 1;
  fs.writeFileSync(path.join(outDir, "static-coverage.json"), `${JSON.stringify({ revision, prismaSitesFound: calls.length + d.unsupported.filter((u) => u.via === "prisma-model").length, prismaReconstructed: calls.length, prismaNotReconstructed: d.unsupported.filter((u) => u.via === "prisma-model").length, sqlResolved: d.queries.length, otherNotTested: d.unsupported.filter((u) => u.via !== "prisma-model").length, notTestedByReason: reasons, callsByModel: Object.fromEntries([...byModel].sort((a, b) => b[1] - a[1])), prismaSetup: d.prisma ?? null, clients: d.clients }, null, 2)}\n`);

  // 3. Controls, by date.
  const log = gitIn(repoDir, ["log", "--first-parent", "--diff-filter=A", "--format=%H %cI", revision, "--", `${chosen.migrations}/*/migration.sql`]).split("\n").filter(Boolean);
  const controls = log.slice(0, proto.controls).map((l) => l.split(" ")[0]!);
  for (const sha of controls) {
    let parent: string;
    try {
      parent = gitIn(repoDir, ["rev-parse", `${sha}^1`]);
    } catch {
      continue;
    }
    runCase(path.join(outDir, `control-${sha.slice(0, 7)}`), { id: `${slug}-control-${sha.slice(0, 7)}`, kind: "control", repository, baseline: parent, candidate: sha, projectDir, selectedBy: `most recent first-parent commits at or before ${revision.slice(0, 12)} that add a migration.sql` });
  }

  // 4. Synthetic changes on top of R.
  const topProp = [...byModel].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0];
  const text = await schemaText(src, chosen.schema);
  const modelName = topProp ? [...text.matchAll(/^model\s+(\w+)/gm)].map((m) => m[1]!).find((n) => n.charAt(0).toLowerCase() + n.slice(1) === topProp) : undefined;
  const probe = modelName ? modelFromSchema(text, modelName) : null;
  fs.writeFileSync(path.join(outDir, "probe.json"), `${JSON.stringify({ rule: "model with the most reconstructed calls at the revision (ties: alphabetical); first plain scalar column in declaration order", topProp: topProp ?? null, probe }, null, 2)}\n`);
  if (probe) {
    const t = `${q(probe.schema)}.${q(probe.table)}`;
    const mig = (kind: string, sql: string) => ({ [`${chosen.migrations}/99990101000000_crashpad_${kind}/migration.sql`]: `-- Crashpad evaluation (${kind}); not part of the project.\n${sql}\n` });
    const synthetic: { kind: string; sql: string; expect: string }[] = [
      { kind: "known-good", sql: `ALTER TABLE ${t} ADD COLUMN "crashpad_probe" TEXT;`, expect: "no regression or changed result from the migration" },
      ...(probe.column ? [{ kind: "breaking-rename", sql: `ALTER TABLE ${t} RENAME COLUMN ${q(probe.column)} TO ${q(`${probe.column}_crashpad_renamed`)};`, expect: `calls that read or write ${probe.table}.${probe.column} with the baseline client fail after the migration` }] : []),
      { kind: "breaking-required", sql: `ALTER TABLE ${t} ADD COLUMN "crashpad_required" TEXT NOT NULL DEFAULT 'x';\nALTER TABLE ${t} ALTER COLUMN "crashpad_required" DROP DEFAULT;`, expect: `creates on ${probe.table} with the baseline client fail after the migration` },
    ];
    for (const s of synthetic) {
      const sha = commitFiles(repoDir, revision, mig(s.kind, s.sql), `Crashpad evaluation: ${s.kind}`);
      runCase(path.join(outDir, s.kind), { id: `${slug}-${s.kind}`, kind: s.kind, repository, baseline: revision, candidate: sha, projectDir, synthetic: { model: probe.name, table: probe.table, column: probe.column, sql: s.sql, expect: s.expect } }, s.kind === "known-good" ? { CRASHPAD_PRISMA_FIDELITY: `${proto.fidelity.sample}:${proto.fidelity.seed}` } : {});
    }
  }
}
process.stderr.write("done\n");
