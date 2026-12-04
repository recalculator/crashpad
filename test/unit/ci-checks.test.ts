import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
// @ts-expect-error: a plain .mjs script with no type declarations
import { evaluate } from "../../.github/scripts/ci-overall.mjs";
import { changeRelevance, inDocPaths, normalizeDocPaths } from "../../src/cloud/relevance.ts";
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

describe("documentation skipping (opt-in, owner-configured paths)", () => {
  const DOCS = ["docs/", "README.md"];

  it("runs checks by default, even for Markdown the application reads at runtime", () => {
    for (const files of [[{ filename: "README.md" }], [{ filename: "prompts/system.md" }], [{ filename: "content/posts/hello.md" }], [{ filename: ".github/CODEOWNERS" }]]) {
      expect(changeRelevance(files, true)).toEqual({ relevant: true, reason: "documentation skipping isn't turned on for this repository" });
      expect(changeRelevance(files, true, []).relevant).toBe(true);
    }
  });

  it("never infers documentation from an extension: Markdown outside the configured paths runs checks", () => {
    expect(changeRelevance([{ filename: "prompts/system.md" }], true, DOCS)).toEqual({ relevant: true, reason: "prompts/system.md is outside the repository's documentation paths" });
    expect(changeRelevance([{ filename: "CODEOWNERS" }], true, DOCS).relevant).toBe(true);
  });

  it("skips when every changed path is inside the configured documentation paths", () => {
    expect(changeRelevance([{ filename: "README.md" }, { filename: "docs/guide/setup.md" }, { filename: "docs/img/x.png" }], true, DOCS)).toEqual({ relevant: false, reason: "every changed file is inside the repository's documentation paths", files: ["README.md", "docs/guide/setup.md", "docs/img/x.png"] });
  });

  it("runs checks when any change is outside those paths", () => {
    expect(changeRelevance([{ filename: "docs/a.md" }, { filename: "prisma/schema.prisma" }], true, DOCS).relevant).toBe(true);
    expect(changeRelevance([{ filename: "docs-site/a.md" }], true, DOCS).relevant).toBe(true); // a folder prefix needs its slash
    expect(changeRelevance([{ filename: "packages/api/README.md" }], true, DOCS).relevant).toBe(true); // exact files are exact
  });

  it("checks a rename whose old or new path is outside the documentation paths", () => {
    expect(changeRelevance([{ filename: "docs/old-schema.md", previous_filename: "db/schema.sql" }], true, DOCS).relevant).toBe(true);
    expect(changeRelevance([{ filename: "src/notes.sql", previous_filename: "docs/notes.md" }], true, DOCS).relevant).toBe(true);
    expect(changeRelevance([{ filename: "docs/b.md", previous_filename: "docs/a.md" }], true, DOCS).relevant).toBe(false);
  });

  it("runs checks when it can't be sure: an incomplete or empty file list", () => {
    expect(changeRelevance([{ filename: "README.md" }], false, DOCS)).toEqual({ relevant: true, reason: "the list of changed files may be incomplete" });
    expect(changeRelevance([], true, DOCS).relevant).toBe(true);
  });

  it("accepts only plain repository paths from the owner", () => {
    expect(normalizeDocPaths([" docs/ ", "README.md", "", "docs/"])).toEqual({ paths: ["README.md", "docs/"] });
    for (const bad of ["/docs/", "../x.md", "docs/*.md", "docs//a.md", "./README.md", ".github/workflows/", ".github/workflows/crashpad.yml", "a\\b"]) expect("error" in normalizeDocPaths([bad]), bad).toBe(true);
    expect("error" in normalizeDocPaths("docs/")).toBe(true);
    expect("error" in normalizeDocPaths(Array.from({ length: 51 }, (_, i) => `d${i}/`))).toBe(true);
    expect(inDocPaths("docs/a.md", ["docs/"])).toBe(true);
    expect(inDocPaths("Docs/a.md", ["docs/"])).toBe(false);
  });
});
