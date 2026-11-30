/**
 * Does Crashpad's failure on this case have the confirmed cause from documenso/documenso#1880
 * (teams without a subscription)? Builds the baseline exactly as Crashpad's default path does
 * (migrations + generated data), then on a copy of it:
 *   1. counts teams without a subscription;
 *   2. applies the workaround posted in #1880 (subscriptions for those teams);
 *   3. applies the candidate's new migrations.
 * If the migration then passes, the failure Crashpad reported has the confirmed cause.
 *
 * Usage: node --experimental-strip-types docs/backtests/documenso-1880-add-organisations/verify-workaround.ts
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseConfigSchema, projectFromDatabaseConfig } from "../../../src/config.ts";
import { PgServer } from "../../../src/db/postgres.ts";
import { runChecks, runScript } from "../../../src/runner.ts";
import { GitSource } from "../../../src/source.ts";

const c = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "case.json"), "utf8"));
const repoDir = path.join(os.homedir(), ".cache", "crashpad-backtests", c.repository.replace("/", "__"));
const server = new PgServer(process.env.CRASHPAD_DATABASE_URL ?? "postgres://localhost:5432/postgres");
const base = new GitSource(repoDir, c.baseline);
const cand = new GitSource(repoDir, c.candidate);
const db = DatabaseConfigSchema.parse({ migrations: "migrations", migrationFormat: "prisma" });
const listDbs = async () => new Set((await server.admin(async (cl) => (await cl.query("SELECT datname FROM pg_database WHERE datname LIKE 'crashpad\\_%'")).rows as Array<{ datname: string }>)).map((x) => x.datname));
const before = await listDbs();
const r = await runChecks({ projectDir: c.projectDir, base: { ref: c.baseline, commit: c.baseline, source: base }, candidate: { label: "candidate", commit: c.candidate, source: cand }, server, loadProject: (src, dir) => projectFromDatabaseConfig(src, dir, db, "(discovered)"), keepDatabases: true, log: () => {} });
const added = r.migrations!.added;
// Only the databases this run created are used and dropped.
const created = [...(await listDbs())].filter((d) => !before.has(d));
const baseDb = created.find((d) => d.startsWith("crashpad_base_"))!;
const result: Record<string, unknown> = { crashpadRun: { exitCode: r.report.exitCode, headline: r.report.headline } };
const copy = PgServer.uniqueName("verify");
await server.createDatabase(copy, baseDb);
const s = await server.connect(copy);
try {
  const q = async (sql: string) => (await s.client.query(sql)).rows;
  result.teams = (await q(`SELECT count(*)::int AS n FROM "Team"`))[0];
  result.teamsWithoutSubscription = (await q(`SELECT count(*)::int AS n FROM "Team" t WHERE t.id NOT IN (SELECT "teamId" FROM "Subscription" WHERE "teamId" IS NOT NULL)`))[0];
  // Without the workaround: the candidate migrations on this copy.
  const runAll = async () => {
    for (const m of added) {
      const out = await runScript(s, m.sql, 120_000);
      if (!out.ok) return { failedAt: m.path, error: out.error.message };
    }
    return { ok: true };
  };
  // Workaround from https://github.com/documenso/documenso/issues/1880 (comment by david-loe).
  await s.client.query(`UPDATE "Team" SET "customerId"=gen_random_uuid()::text WHERE "customerId" IS NULL`);
  await s.client.query(`INSERT INTO "Subscription" ("status", "planId", "priceId", "teamId", "updatedAt")
    SELECT 'ACTIVE', gen_random_uuid()::text, 'free', t.id, current_timestamp FROM "Team" t
    WHERE t.id NOT IN (SELECT "teamId" FROM "Subscription" WHERE "teamId" IS NOT NULL) AND t.id IS NOT NULL`);
  result.afterWorkaround = await runAll();
} finally {
  await s.close();
  for (const d of [copy, ...created]) await server.dropDatabase(d).catch(() => {});
}
fs.writeFileSync(path.join(import.meta.dirname, "verify-workaround.json"), `${JSON.stringify({ ranAt: new Date().toISOString(), ...result }, null, 2)}\n`);
console.log(JSON.stringify(result, null, 2));
