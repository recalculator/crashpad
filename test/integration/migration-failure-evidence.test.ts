import fs from "node:fs";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { discoverer } from "../../src/discovery/index.ts";
import { GitSource } from "../../src/source.ts";
import { runSuite, type SuiteResult } from "../../src/suite/runner.ts";
import { DB_URL, g, tempDir } from "../helpers/project.ts";

/**
 * A failed migration says what data it failed on, and whether it also fails without data.
 *
 * The schema lets two tables reference the same parent row, which an application may never do
 * (each document and each template gets its own file row, say). Generated data does it, because
 * the schema allows it, so a migration that merges both tables under a unique key fails on the
 * synthetic rows. That is a failure on schema-valid data of unknown application validity, and
 * the report must say so rather than present it as a failure on the application's data.
 */

const BASE: Record<string, string> = {
  "package.json": JSON.stringify({ name: "files", private: true }),
  "db/migrations/001_init.sql": `
CREATE TABLE blobs (id text PRIMARY KEY, body text);
CREATE TABLE docs (id serial PRIMARY KEY, blob_id text NOT NULL UNIQUE REFERENCES blobs(id));
CREATE TABLE templates (id serial PRIMARY KEY, blob_id text NOT NULL UNIQUE REFERENCES blobs(id));
`,
};

let repo: string;
let baseSha: string;

beforeAll(() => {
  repo = tempDir("crashpad-migfail-");
  g(repo, "init", "-q", "-b", "main");
  for (const [f, c] of Object.entries(BASE)) {
    fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true });
    fs.writeFileSync(path.join(repo, f), c);
  }
  g(repo, "add", "-A");
  g(repo, "commit", "-q", "-m", "baseline");
  baseSha = g(repo, "rev-parse", "HEAD");
});

async function check(files: Record<string, string>, label: string): Promise<SuiteResult> {
  g(repo, "checkout", "-q", "-B", label, baseSha);
  for (const [f, c] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true });
    fs.writeFileSync(path.join(repo, f), c);
  }
  g(repo, "add", "-A");
  g(repo, "commit", "-q", "-m", label);
  const head = g(repo, "rev-parse", "HEAD");
  return runSuite({
    repoRoot: repo,
    projectDir: ".",
    base: { ref: "main", commit: baseSha, source: new GitSource(repo, baseSha, "main") },
    candidate: { label, commit: head, source: new GitSource(repo, head, label), code: { root: repo, commit: head } },
    databaseUrl: DB_URL,
    discover: discoverer(),
    deadlineMs: 120_000,
  });
}

describe("failed migrations: evidence about the data they failed on", () => {
  it("a failure that only occurs with synthetic rows is labelled as such, not as a failure on application data", async () => {
    const r = await check({
      "db/migrations/002_items.sql": "CREATE TABLE items (blob_id text NOT NULL UNIQUE);\nINSERT INTO items SELECT blob_id FROM docs UNION ALL SELECT blob_id FROM templates;\n",
    }, "merge");
    const db = r.report.database!;
    const m = db.migrations.new[0]!;
    expect(m.status).toBe("failed");
    expect(m.error?.code).toBe("23505");
    expect(m.failureEvidence).toMatchObject({ data: "synthetic", withoutData: "applied" });
    expect(m.failureEvidence!.summary).toMatch(/whether your application can produce them is unknown/);
    expect(db.headline).toMatch(/failed \(only with synthetic data; application validity unknown\)/);
    const f = r.report.findings.find((x) => x.id === "database:migration:db/migrations/002_items.sql")!;
    expect(f.message).toMatch(/not that it fails on your data/);
    expect(r.report.exitCode).toBe(1);
  }, 180_000);

  it("a failure that also occurs without data is labelled as independent of data", async () => {
    const r = await check({ "db/migrations/002_bad.sql": "ALTER TABLE docs DROP COLUMN missing;\n" }, "bad");
    const m = r.report.database!.migrations.new[0]!;
    expect(m.status).toBe("failed");
    expect(m.failureEvidence).toMatchObject({ data: "synthetic", withoutData: "failed" });
    expect(m.failureEvidence!.summary).toMatch(/doesn't depend on data/);
    expect(r.report.database!.headline).toMatch(/failed \(also without data\)/);
  }, 180_000);
});
