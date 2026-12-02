/**
 * Mechanical selection of held-out repositories for a Prisma evaluation. Reads only GitHub
 * metadata (search results, default branch, file tree), each candidate Prisma schema's
 * datasource block, and the lockfile's @prisma/client version. No application code.
 *
 *   node scripts/eval/select-heldout.ts <selection.json>
 *
 * selection.json: { query, count, exclude: [owner/name], out }
 * Candidates are taken in the search's star order; the first `count` eligible ones are
 * pinned at their default branch's HEAD. Every candidate considered is recorded with why it
 * was or wasn't selected.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

interface Selection { query: string; count: number; exclude: string[]; out: string; supported: { min: [number, number]; belowMajor: number } }
const selPath = path.resolve(process.argv[2]!);
const sel = JSON.parse(fs.readFileSync(selPath, "utf8")) as Selection;
const gh = (p: string): any => JSON.parse(execFileSync("gh", ["api", "-H", "Accept: application/vnd.github+json", p], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 }));
const raw = (repo: string, sha: string, file: string): string | null => {
  try {
    return execFileSync("gh", ["api", "-H", "Accept: application/vnd.github.raw", `repos/${repo}/contents/${encodeURIComponent(file).replace(/%2F/g, "/")}?ref=${sha}`], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  } catch {
    return null;
  }
};

const considered: Record<string, unknown>[] = [];
const pinned: { repository: string; revision: string }[] = [];
const startedAt = new Date().toISOString();
outer: for (let page = 1; page <= 10; page++) {
  const res = gh(`search/repositories?q=${encodeURIComponent(sel.query)}&sort=stars&order=desc&per_page=100&page=${page}`);
  if (!res.items?.length) break;
  for (const it of res.items as { full_name: string; default_branch: string; stargazers_count: number; pushed_at: string; archived: boolean; fork: boolean }[]) {
    if (pinned.length >= sel.count) break outer;
    const rec: Record<string, unknown> = { repository: it.full_name, stars: it.stargazers_count, pushedAt: it.pushed_at };
    considered.push(rec);
    if (sel.exclude.includes(it.full_name)) {
      rec.outcome = "excluded: examined before (development or earlier held-out set)";
      continue;
    }
    if (it.archived || it.fork) {
      rec.outcome = "excluded: archived or fork";
      continue;
    }
    const sha = gh(`repos/${it.full_name}/commits/${encodeURIComponent(it.default_branch)}`).sha as string;
    rec.revision = sha;
    const tree = gh(`repos/${it.full_name}/git/trees/${sha}?recursive=1`);
    if (tree.truncated) {
      rec.outcome = "excluded: file tree too large to list (truncated by GitHub)";
      continue;
    }
    const paths = (tree.tree as { path: string; type: string }[]).filter((x) => x.type === "blob").map((x) => x.path);
    const skip = /(^|\/)(node_modules|examples?|test|tests|__tests__|fixtures?|e2e)\//;
    const schemas = paths.filter((p) => p.endsWith(".prisma") && !skip.test(p));
    const migrations = paths.filter((p) => /(^|\/)migrations\/[^/]+\/migration\.sql$/.test(p) && !skip.test(p));
    rec.schemas = schemas.length;
    rec.migrations = migrations.length;
    if (!schemas.length) {
      rec.outcome = "not eligible: no Prisma schema";
      continue;
    }
    // Datasource blocks only (the provider line).
    const providers = new Set<string>();
    for (const s of schemas.slice(0, 12)) {
      const t = raw(it.full_name, sha, s);
      const block = t ? /datasource\s+\w+\s*\{[^}]*\}/s.exec(t)?.[0] : null;
      const p = block ? /provider\s*=\s*"([^"]+)"/.exec(block)?.[1] : null;
      if (p) providers.add(p);
    }
    rec.providers = [...providers];
    if (!providers.has("postgresql") && !providers.has("postgres")) {
      rec.outcome = `not eligible: no PostgreSQL datasource (${[...providers].join(", ") || "none found"})`;
      continue;
    }
    if (!migrations.length) {
      rec.outcome = "not eligible: no committed migrations/<name>/migration.sql";
      continue;
    }
    // @prisma/client version from the root lockfile.
    const lockName = ["pnpm-lock.yaml", "package-lock.json", "yarn.lock", "bun.lock"].find((l) => paths.includes(l));
    const lock = lockName ? raw(it.full_name, sha, lockName) : null;
    const m = lock ? (/['"]?@prisma\/client@(\d+\.\d+\.\d+)/.exec(lock) ?? /node_modules\/@prisma\/client"\s*:\s*\{\s*"version"\s*:\s*"(\d+\.\d+\.\d+)"/.exec(lock) ?? /"@prisma\/client@[^"]*":\s*\n\s*version\s+"(\d+\.\d+\.\d+)"/.exec(lock)) : null;
    rec.lockfile = lockName ?? null;
    rec.prismaClient = m?.[1] ?? null;
    if (!m) {
      rec.outcome = "not eligible: @prisma/client version not found in a root lockfile";
      continue;
    }
    const [maj, min] = m[1]!.split(".").map(Number) as [number, number];
    if (maj >= sel.supported.belowMajor || maj < sel.supported.min[0] || (maj === sel.supported.min[0] && min < sel.supported.min[1])) {
      rec.outcome = `not eligible: Prisma ${m[1]} outside the supported range`;
      continue;
    }
    rec.outcome = "selected";
    pinned.push({ repository: it.full_name, revision: sha });
  }
}
fs.mkdirSync(path.dirname(path.resolve(sel.out)), { recursive: true });
fs.writeFileSync(path.resolve(sel.out), `${JSON.stringify({ selection: sel, startedAt, finishedAt: new Date().toISOString(), pinned, considered }, null, 2)}\n`);
console.log(JSON.stringify({ pinned, considered: considered.length }, null, 1));
