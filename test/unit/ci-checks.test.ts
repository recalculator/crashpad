import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
// @ts-expect-error: a plain .mjs script with no type declarations
import { evaluate } from "../../.github/scripts/ci-overall.mjs";
import { changeRelevance, isDocumentation } from "../../src/cloud/relevance.ts";
import { workflowYaml } from "../../src/cloud/workflow.ts";

const ROOT = path.resolve(import.meta.dirname, "../..");
const SCRIPT = path.join(ROOT, ".github/scripts/ci-overall.mjs");
const ci = parse(fs.readFileSync(path.join(ROOT, ".github/workflows/ci.yml"), "utf8"));

/** Runs the aggregate script exactly as the workflow step does. */
function overall(needs: unknown, allowed = ""): { code: number; out: string } {
  try {
    const out = execFileSync(process.execPath, [SCRIPT], { env: { PATH: process.env.PATH, NEEDS: JSON.stringify(needs), ALLOWED_SKIPS: allowed }, encoding: "utf8" });
    return { code: 0, out };
  } catch (e: any) {
    return { code: e.status, out: String(e.stdout) };
  }
}

const all = (result: string, over: Record<string, string> = {}) => Object.fromEntries(["test", "postgres-versions", "action-self-test"].map((j) => [j, { result: over[j] ?? result, outputs: {} }]));

describe("CI — Overall (Crashpad's own CI aggregate)", () => {
  it("passes only when every required job succeeded", () => {
    expect(overall(all("success")).code).toBe(0);
  });

  it.each(["failure", "cancelled", "skipped"])("fails when one required job is %s", (result) => {
    const r = overall(all("success", { "postgres-versions": result }));
    expect(r.code).toBe(1);
    expect(r.out).toContain(`FAILED  postgres-versions: ${result}`);
  });

  it("fails on unknown results, a missing result and an empty `needs`", () => {
    expect(overall(all("success", { test: "neutral" })).code).toBe(1);
    expect(overall({ test: {} }).code).toBe(1);
    expect(overall({}).code).toBe(1);
    expect(evaluate({}).ok).toBe(false);
  });

  it("accepts a skip only for a job listed in ALLOWED_SKIPS, never a failure or cancellation", () => {
    expect(overall(all("success", { "action-self-test": "skipped" }), "action-self-test").code).toBe(0);
    expect(overall(all("success", { "action-self-test": "failure" }), "action-self-test").code).toBe(1);
    expect(overall(all("success", { "action-self-test": "cancelled" }), "action-self-test").code).toBe(1);
    expect(overall(all("success", { test: "skipped" }), "action-self-test").code).toBe(1);
  });

  it("is wired to wait for every other CI job and to run even when they fail or are cancelled", () => {
    const jobs = ci.jobs as Record<string, any>;
    const others = Object.keys(jobs).filter((j) => j !== "overall");
    expect(jobs.overall.name).toBe("CI — Overall");
    expect([...jobs.overall.needs].sort()).toEqual(others.sort());
    expect(jobs.overall.if).toBe("always()");
    expect(jobs.overall.steps.at(-1).run).toBe("node .github/scripts/ci-overall.mjs");
    expect(jobs.overall.steps.at(-1).env.NEEDS).toBe("${{ toJSON(needs) }}");
    expect(jobs.overall.steps.at(-1).env.ALLOWED_SKIPS).toBe("");
    // The compatibility coverage is unchanged: Node 22/24, PostgreSQL 13–18 (16 in the test job).
    expect(jobs.test.strategy.matrix.node).toEqual(["22.x", "24.x"]);
    expect(jobs["postgres-versions"].strategy.matrix.postgres).toEqual(["13", "14", "15", "17", "18"]);
  });

  it("never hides failures with continue-on-error, in any workflow", () => {
    for (const f of fs.readdirSync(path.join(ROOT, ".github/workflows"))) {
      expect(fs.readFileSync(path.join(ROOT, ".github/workflows", f), "utf8"), f).not.toMatch(/continue-on-error/);
    }
  });
});

describe("the workflow installed in a project", () => {
  const yml = parse(workflowYaml({ serviceUrl: "https://crashpad.example.com", crashpadCommit: "a".repeat(40), postgres: true }));

  it("has one runner job and none of Crashpad's own Node/PostgreSQL compatibility matrix", () => {
    expect(Object.keys(yml.jobs)).toEqual(["crashpad"]);
    const job = yml.jobs.crashpad;
    expect(job.name).toBe("Crashpad runner");
    expect(job.strategy).toBeUndefined();
    expect(JSON.stringify(yml)).not.toMatch(/matrix/);
    expect(job.services.postgres.image).toBe("postgres:16");
    expect(job.steps.map((s: any) => s.uses ?? s.name)).toEqual([expect.stringMatching(/^actions\/checkout@/), expect.stringMatching(/^actions\/setup-node@/), expect.stringMatching(/^Install Crashpad /), "Crashpad"]);
    expect(JSON.stringify(yml)).not.toMatch(/vitest|npm test|typecheck|continue-on-error/);
  });
});

describe("documentation-only relevance", () => {
  it("recognizes prose documentation and conventional repository files only", () => {
    for (const p of ["README.md", "docs/guide/setup.markdown", "docs/x.rst", "a/b.adoc", "LICENSE", "CHANGELOG.md", "packages/api/CHANGELOG", ".github/CODEOWNERS"]) expect(isDocumentation(p), p).toBe(true);
    for (const p of ["schema.prisma", "db/migrations/001.sql", "src/notes.ts", "package.json", "package-lock.json", ".env.example", "docs/openapi.yaml", "pages/about.mdx", "public/logo.png", "notes.txt", "crashpad.checks.json", ".github/workflows/crashpad.yml", "Dockerfile", "vendor/sub"]) expect(isDocumentation(p), p).toBe(false);
  });

  it("skips only when every changed path is documentation", () => {
    expect(changeRelevance([{ filename: "README.md" }, { filename: "docs/a.md" }], true)).toEqual({ relevant: false, reason: "every changed file is documentation", files: ["README.md", "docs/a.md"] });
    expect(changeRelevance([{ filename: "README.md" }, { filename: "prisma/schema.prisma" }], true).relevant).toBe(true);
  });

  it("checks a rename whose old or new path isn't documentation", () => {
    expect(changeRelevance([{ filename: "docs/old-schema.md", previous_filename: "db/schema.sql" }], true).relevant).toBe(true);
    expect(changeRelevance([{ filename: "src/notes.sql", previous_filename: "notes.md" }], true).relevant).toBe(true);
    expect(changeRelevance([{ filename: "docs/b.md", previous_filename: "docs/a.md" }], true).relevant).toBe(false);
  });

  it("runs the checks when it can't be sure: an incomplete or empty file list", () => {
    expect(changeRelevance([{ filename: "README.md" }], false)).toEqual({ relevant: true, reason: "the list of changed files may be incomplete" });
    expect(changeRelevance([], true).relevant).toBe(true);
  });
});
