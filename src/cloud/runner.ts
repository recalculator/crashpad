import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { annotations } from "../companion/worker.ts";
import { discoverer } from "../discovery/index.ts";
import { git, gitOut } from "../git.ts";
import { verifyProposal } from "../repair/verify-proposal.ts";
import { GitSource } from "../source.ts";
import { renderSuiteMarkdown } from "../suite/markdown.ts";
import { runSuite } from "../suite/runner.ts";
import { requestActionsToken } from "./oidc.ts";
import type { Plan } from "../service/cloud.ts";

/**
 * `crashpad cloud run`: the step in the repository's Crashpad workflow.
 *
 * 1. Proves to the service which repository and run this is (GitHub OIDC token), and
 *    asks what to do. The service decides from the token and GitHub's API.
 * 2. Removes the OIDC request credentials from its environment BEFORE any repository
 *    code runs, so code under test cannot obtain a token and report on its own; the
 *    report is sent with a one-time secret that exists only in this process.
 * 3. Runs the check (or verifies a proposed repair) exactly as the companion does, with a
 *    disposable PostgreSQL from the workflow's service container, and reports.
 * The job's own exit status reflects only whether Crashpad could run and report; the
 * verdict is the "Crashpad" check run the service publishes.
 */

export interface CloudRunOptions {
  service: string;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  log?: (m: string) => void;
  /** Tests: obtain the OIDC token some other way. */
  token?: () => Promise<string | null>;
}

const SCRUB = ["ACTIONS_ID_TOKEN_REQUEST_URL", "ACTIONS_ID_TOKEN_REQUEST_TOKEN", "ACTIONS_RUNTIME_TOKEN", "ACTIONS_RUNTIME_URL", "ACTIONS_CACHE_URL", "ACTIONS_RESULTS_URL"];

async function post<T>(service: string, p: string, body: unknown): Promise<T> {
  const r = await fetch(`${service.replace(/\/$/, "")}${p}`, { method: "POST", headers: { "content-type": "application/json", "user-agent": "crashpad-cloud-runner" }, body: JSON.stringify(body), signal: AbortSignal.timeout(120_000) });
  const j = (await r.json().catch(() => ({}))) as T & { error?: string };
  if (!r.ok) throw new Error(`the Crashpad service answered ${r.status}: ${j.error ?? "no details"}`);
  return j;
}

async function summary(env: NodeJS.ProcessEnv, md: string): Promise<void> {
  if (env.GITHUB_STEP_SUMMARY) await fs.appendFile(env.GITHUB_STEP_SUMMARY, `${md}\n`).catch(() => {});
}

export async function cloudRun(o: CloudRunOptions): Promise<number> {
  const env = o.env ?? process.env;
  const log = o.log ?? ((m: string) => process.stderr.write(`crashpad: ${m}\n`));
  const cwd = o.cwd ?? env.GITHUB_WORKSPACE ?? process.cwd();
  const service = o.service.replace(/\/$/, "");
  if (!/^https?:\/\//.test(service)) throw new Error("CRASHPAD_SERVICE must be the service's URL");
  const event = env.GITHUB_EVENT_PATH ? JSON.parse(await fs.readFile(env.GITHUB_EVENT_PATH, "utf8")) : {};
  const prNumber: number | undefined = event.pull_request?.number;

  const token = o.token ? await o.token() : await requestActionsToken(new URL(service).origin, env);
  for (const k of SCRUB) delete env[k];
  if (!token) {
    const fork = event.pull_request && event.pull_request.head?.repo?.full_name !== event.pull_request.base?.repo?.full_name;
    const msg = fork ? "Pull requests from forks are not checked by Crashpad's cloud checks (GitHub issues no OIDC token to them)." : "No GitHub OIDC token is available: the workflow needs `permissions: id-token: write`.";
    log(msg);
    await summary(env, `**Crashpad:** ${msg}`);
    return fork ? 0 : 1;
  }

  const plan = await post<Plan>(service, "/api/cloud/plan", { oidc: token, ...(prNumber ? { prNumber } : {}) });
  log(`plan: ${plan.kind}: ${plan.message}`);
  if (plan.kind === "none") {
    await summary(env, `**Crashpad:** nothing to run (${plan.message}).`);
    return 0;
  }
  // Discovery caches and stored settings live in a throwaway home on the runner.
  env.CRASHPAD_HOME = await fs.mkdtemp(path.join(env.RUNNER_TEMP ?? os.tmpdir(), "crashpad-home-"));
  const databaseUrl = env.DATABASE_URL ?? "postgres://postgres:postgres@localhost:5432/postgres";
  const shas = [plan.baseSha!, plan.headSha!, ...(plan.proposalSha ? [plan.proposalSha] : [])];
  for (const sha of shas) {
    if (!(await git(cwd, ["cat-file", "-e", `${sha}^{commit}`]).then(() => true, () => false))) throw new Error(`commit ${sha} is not in the checkout (the workflow needs actions/checkout with fetch-depth: 0)`);
  }
  const baseCommit = await gitOut(cwd, ["merge-base", plan.baseSha!, plan.headSha!]);
  const report = async (body: Record<string, unknown>) => {
    const r = await post<{ ok: boolean }>(service, "/api/cloud/report", { runId: plan.runId, runSecret: plan.runSecret, ...body });
    log(`reported: ${JSON.stringify(r).slice(0, 300)}`);
  };

  try {
    if (plan.kind === "check") {
      const { report: rep, candidateConfig } = await runSuite({
        repoRoot: cwd,
        projectDir: ".",
        base: { ref: plan.baseRef!, commit: baseCommit, source: new GitSource(cwd, baseCommit, `git ${plan.baseRef}`) },
        candidate: { label: `#${plan.prNumber} (${plan.headRef})`, commit: plan.headSha!, source: new GitSource(cwd, plan.headSha!, `git ${plan.headSha!.slice(0, 12)}`), code: { root: cwd, commit: plan.headSha! } },
        databaseUrl,
        discover: discoverer(),
        log: (m) => log(`  ${m}`),
      });
      const md = renderSuiteMarkdown(rep, { maxDetails: 15 });
      await summary(env, md);
      await report({ exitCode: rep.exitCode, headline: rep.headline, markdown: md, annotations: annotations(rep), testCommands: (candidateConfig?.tests ?? []).map((t) => t.join(" ")) });
      return 0;
    }
    const v = await verifyProposal({
      repoRoot: cwd,
      projectDir: ".",
      base: { ref: plan.baseRef!, commit: baseCommit },
      failing: { label: `#${plan.prNumber} (${plan.headRef})`, commit: plan.headSha! },
      proposal: plan.proposalSha!,
      databaseUrl,
      discover: discoverer(),
      log: (m) => log(`  ${m}`),
    });
    const md = [`**Proposal ${plan.proposalSha!.slice(0, 12)}: ${v.verified ? "verified" : "not verified"}.** ${v.reason}`, v.changedFiles.length ? `\nChanged files: ${v.changedFiles.map((f) => `\`${f}\``).join(", ")}` : "", v.verification ? `\n${renderSuiteMarkdown(v.verification, { maxDetails: 10, title: "Verification against the original expectations" })}` : ""].join("\n");
    await summary(env, md);
    await report({ exitCode: v.exitCode, verified: v.verified, reason: v.reason, changedFiles: v.changedFiles, headline: v.verified ? "Proposal verified" : `Proposal not verified: ${v.reason}`.slice(0, 250), markdown: md });
    return 0;
  } catch (err) {
    const msg = (err as Error).message;
    log(`failed: ${msg}`);
    await report({ exitCode: 2, headline: "Crashpad could not run on GitHub Actions", markdown: `The workflow run hit an error, so nothing was verified:\n\n\`\`\`\n${msg.slice(0, 3000)}\n\`\`\``, ...(plan.kind === "verify" ? { verified: false, reason: `the verification run failed: ${msg.slice(0, 300)}` } : {}) }).catch(() => {});
    return 1;
  }
}
