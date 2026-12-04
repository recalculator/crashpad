import { createHash } from "node:crypto";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { GitHubHttpError } from "../github/client.ts";
import { OidcError, OidcVerifier, type ActionsClaims } from "../cloud/oidc.ts";
import { fireRoutine, handoffPayload, HANDOFF_BRANCH_PREFIX, REPAIR_BRANCH_PREFIX, repairPayload, type FireResult } from "../cloud/routine.ts";
import { SecretBox } from "../cloud/secrets.ts";
import { changeRelevance, type ChangedFile, SKIPPED_TITLE, skippedSummary } from "../cloud/relevance.ts";
import { gitBlobSha, SETUP_BRANCH, WORKFLOW_PATH, workflowYaml } from "../cloud/workflow.ts";
import { CHECK_NAME, PRODUCT_CHECK_NAME } from "./check-names.ts";
import { FIX_BRANCH_PREFIX } from "./policy.ts";
import { hashToken, isActive, type CloudRepo, type Connection, type Job } from "./store.ts";
import type { CrashpadService } from "./server.ts";

/**
 * The cloud path of the service. The service still only coordinates:
 * - checks and repair verification run in the repository's own GitHub Actions
 *   (the Crashpad workflow), which proves its identity with a GitHub OIDC token and
 *   then reports with a one-time secret handed out for that run;
 * - repairs are proposed by the owner's Claude cloud task, fired through its documented
 *   API trigger; the task pushes a `claude/crashpad-repair-<job>` branch, which the
 *   workflow verifies independently, and only a verified proposal becomes a draft fix PR
 *   (re-committed by the App onto the exact failing commit, with the identical tree).
 * The service never runs repository code and never reads a Claude session (the trigger
 * token has no read access): what happened is learned from GitHub alone.
 */

export class CloudHttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** How long a launched repair may take before Crashpad stops waiting for its branch. */
export const PROPOSAL_TIMEOUT_MS = 90 * 60_000;
/** How long a workflow run may hold a job without reporting. */
export const RUN_TIMEOUT_MS = 60 * 60_000;
const HANDOFF_WAIT_MS = 30 * 60_000;
const MAX_SUMMARY = 65_000;

export interface CloudOptions {
  /** The audience workflow runs request their OIDC token for: the service's public origin. */
  audience: string;
  /** Public origin of the service (written into the workflow). */
  publicUrl: string | null;
  /** Commit of Crashpad that generated workflows install. */
  crashpadCommit: string | null;
  box: SecretBox;
  oidc?: OidcVerifier;
  /** Tests only: where routine fires go, and how. Production always uses api.anthropic.com. */
  anthropicApi?: string;
  fetchImpl?: typeof fetch;
}

export interface Plan {
  kind: "none" | "check" | "verify";
  message: string;
  runId?: string;
  runSecret?: string;
  repo?: string;
  prNumber?: number;
  baseSha?: string;
  baseRef?: string;
  headSha?: string;
  headRef?: string;
  proposalSha?: string;
}

function newSecret(): { secret: string; hash: string } {
  const secret = `cpr_${randomBytes(32).toString("base64url")}`;
  return { secret, hash: hashToken(secret) };
}

function sameHash(a: string | undefined, b: string): boolean {
  if (!a) return false;
  const x = Buffer.from(a, "hex");
  const y = Buffer.from(b, "hex");
  return x.length === y.length && timingSafeEqual(x, y);
}

export class CloudCoordinator {
  private svc: CrashpadService;
  readonly o: CloudOptions;
  private oidc: OidcVerifier;

  constructor(svc: CrashpadService, o: CloudOptions) {
    this.svc = svc;
    this.o = o;
    this.oidc = o.oidc ?? new OidcVerifier({ audience: o.audience });
  }

  private get store() {
    return this.svc.store;
  }

  private log(m: string) {
    this.svc.logLine(m);
  }

  installationFor(repo: string): number | null {
    for (const i of this.svc.installations()) if (this.store.repoAllowed(i.id, repo)) return i.id;
    return null;
  }

  /** The check-run name for a repository (see PRODUCT_CHECK_NAME): what its setup recorded, else the original name. */
  checkNameFor(repo: string): string {
    const cloud = this.store.policy(repo)?.cloud;
    return cloud?.checkName ?? CHECK_NAME;
  }

  /** The name a cloud setup records: kept if the repository was set up before, the product name if it's new. */
  private setupCheckName(prev: CloudRepo | undefined): string {
    return prev ? (prev.checkName ?? CHECK_NAME) : PRODUCT_CHECK_NAME;
  }

  isCloud(repo: string): boolean {
    return !!this.store.policy(repo)?.cloud?.enabled;
  }

  connectionFor(repo: string): Connection | null {
    const id = this.store.policy(repo)?.cloud?.connectionId;
    return id ? this.store.connection(id) : null;
  }

  queuedText(): { title: string; summary: string } {
    return { title: "Waiting for this repository's Crashpad workflow", summary: `Crashpad runs this check on the repository's own GitHub Actions runners (\`${WORKFLOW_PATH}\`). It starts when the workflow run for this commit begins. If the workflow is not on the base branch yet, merge Crashpad's setup pull request first.` };
  }

  private runUrl(repo: string, runId: string): string {
    return `${this.svc.cfg.webUrl.replace(/\/$/, "")}/${repo}/actions/runs/${runId}`;
  }

  // ---------------------------------------------------------------- workflow runs

  private async claims(token: unknown): Promise<ActionsClaims> {
    if (typeof token !== "string" || !token) throw new CloudHttpError(401, "an OIDC token from GitHub Actions is required");
    try {
      return await this.oidc.verify(token);
    } catch (err) {
      if (err instanceof OidcError) throw new CloudHttpError(401, `GitHub Actions token rejected: ${err.message}`);
      throw err;
    }
  }

  /** A workflow run asks what to do. Every fact is taken from the verified token and GitHub's API, not from the runner. */
  async plan(body: { oidc?: string; prNumber?: number }): Promise<Plan> {
    const c = await this.claims(body.oidc);
    const repo = c.repository;
    let installationId = this.installationFor(repo);
    if (installationId === null) {
      // Possibly a repository added while a webhook was missed: refresh this owner's installations.
      for (const i of this.svc.installations()) if (i.account.toLowerCase() === c.repository_owner.toLowerCase()) await this.svc.reconcileInstallation(i.id, { minIntervalMs: 10_000 });
      installationId = this.installationFor(repo);
    }
    if (installationId === null) return { kind: "none", message: `${repo} is not in the Crashpad App's repository selection; nothing to do` };
    if (!this.isCloud(repo)) return { kind: "none", message: `cloud checks are not turned on for ${repo} in Crashpad; nothing to do` };
    if (c.event_name === "pull_request") return this.planCheck(c, installationId, Number(body.prNumber));
    if (c.event_name === "push" && c.ref.startsWith(`refs/heads/${REPAIR_BRANCH_PREFIX}`)) return this.planVerify(c, installationId);
    return { kind: "none", message: `nothing to do for a ${c.event_name} event on ${c.ref}` };
  }

  /** The pull request's changed files (GitHub lists at most 3,000); `complete` is false when the list may be cut off. */
  private async changedFiles(installationId: number, repo: string, pr: any): Promise<{ files: ChangedFile[]; complete: boolean }> {
    const files: ChangedFile[] = [];
    for (let page = 1; page <= 30; page++) {
      const batch = await this.svc.app.asInstallation<ChangedFile[]>(installationId, "GET", `/repos/${repo}/pulls/${pr.number}/files?per_page=100&page=${page}`);
      files.push(...batch);
      if (batch.length < 100) return { files, complete: true };
    }
    return { files, complete: false };
  }

  private async workflowTrusted(installationId: number, repo: string, pr: any, listed?: ChangedFile[]): Promise<{ ok: boolean; reason: string }> {
    const files = listed ?? (await this.changedFiles(installationId, repo, pr)).files;
    if (!files.some((f) => f.filename === WORKFLOW_PATH)) return { ok: true, reason: "the pull request does not change the Crashpad workflow" };
    const cloud = this.store.policy(repo)?.cloud;
    const setup = cloud?.setupPr;
    if (setup && pr.number === setup.number && pr.head.ref === setup.branch) {
      const f = await this.svc.app.asInstallation<{ sha: string }>(installationId, "GET", `/repos/${repo}/contents/${WORKFLOW_PATH}?ref=${pr.head.sha}`).catch(() => null);
      if (f?.sha === setup.blobSha) return { ok: true, reason: "Crashpad's own setup pull request, with the workflow exactly as generated" };
    }
    if (cloud?.manualWorkflow) {
      // The owner added the generated file themselves; trust it only byte for byte.
      const f = await this.svc.app.asInstallation<{ sha: string; content?: string; encoding?: string }>(installationId, "GET", `/repos/${repo}/contents/${WORKFLOW_PATH}?ref=${pr.head.sha}`).catch(() => null);
      if (f?.sha === cloud.manualWorkflow.blobSha) return { ok: true, reason: "the workflow is exactly the file Crashpad generated for this repository" };
      // GitHub's editor may change line endings or the final newline; nothing else is tolerated.
      const text = f?.content && f.encoding === "base64" ? Buffer.from(f.content, "base64").toString("utf8") : null;
      if (text !== null && cloud.manualWorkflow.normalizedSha256 && normalizedHash(text) === cloud.manualWorkflow.normalizedSha256) return { ok: true, reason: "the workflow is the file Crashpad generated for this repository (differing only in line endings or the final newline)" };
    }
    return { ok: false, reason: `this pull request changes ${WORKFLOW_PATH}, so a result reported by that workflow cannot be trusted` };
  }

  private async planCheck(c: ActionsClaims, installationId: number, prNumber: number): Promise<Plan> {
    if (!Number.isInteger(prNumber) || prNumber <= 0) return { kind: "none", message: "no pull request number" };
    const repo = c.repository;
    const pr = await this.svc.app.asInstallation<any>(installationId, "GET", `/repos/${repo}/pulls/${prNumber}`);
    if (pr.state !== "open") return { kind: "none", message: `#${prNumber} is ${pr.state}` };
    const untrusted = this.store.jobs().find((j) => j.kind === "check" && j.repo === repo && j.prNumber === prNumber && j.headSha === pr.head.sha && !j.trusted);
    if (untrusted) return { kind: "none", message: `not run: ${untrusted.policyReason}` };
    let job = this.store.jobs().find((j) => j.kind === "check" && j.repo === repo && j.prNumber === prNumber && j.headSha === pr.head.sha && isActive(j));
    if (!job) job = (await this.svc.enqueueCheck({ installationId, repo, pr, rerun: true })) ?? undefined;
    if (!job) return { kind: "none", message: "no check is pending for this commit" };
    if (!job.trusted) return { kind: "none", message: `not run: ${job.policyReason}` };
    const changed = await this.changedFiles(installationId, repo, pr);
    const trust = await this.workflowTrusted(installationId, repo, pr, changed.files);
    if (!trust.ok) {
      this.store.update(job, { status: "failed", result: { exitCode: 2, headline: "Not trusted: the PR changes the Crashpad workflow" } });
      await this.svc.updateCheckRunFor(job, { status: "completed", conclusion: "failure", completed_at: new Date().toISOString(), output: { title: "Not checked: this pull request changes the Crashpad workflow", summary: `${trust.reason}. Nothing was verified. Changes to \`${WORKFLOW_PATH}\` should come from Crashpad's setup pull request.` } }).catch(() => {});
      return { kind: "none", message: trust.reason };
    }
    // Only when the repository's admin opted in: changes entirely inside the configured
    // documentation paths complete without running anything. Neutral, never success,
    // because nothing was verified. The paths come from the service's store, never the PR.
    const docsSkip = this.store.policy(repo)?.cloud?.docsSkip;
    const relevance = changeRelevance(changed.files, changed.complete, docsSkip?.paths ?? []);
    if (!relevance.relevant) {
      this.store.update(job, { status: "completed", result: { exitCode: 0, headline: SKIPPED_TITLE } });
      await this.svc.updateCheckRunFor(job, { status: "completed", conclusion: "neutral", completed_at: new Date().toISOString(), details_url: this.runUrl(repo, c.run_id), output: { title: SKIPPED_TITLE, summary: skippedSummary(relevance.files, docsSkip!.paths, docsSkip!.setBy) } });
      return { kind: "none", message: `${SKIPPED_TITLE} (${relevance.reason})` };
    }
    const { secret, hash } = newSecret();
    this.store.update(job, { status: "leased", leasedBy: `actions:${c.run_id}`, leaseExpires: Date.now() + RUN_TIMEOUT_MS, attempts: job.attempts + 1, cloud: { ...job.cloud, actionsRunId: c.run_id, runSecretHash: hash } });
    await this.svc.updateCheckRunFor(job, { status: "in_progress", started_at: new Date().toISOString(), details_url: this.runUrl(repo, c.run_id), output: { title: "Running on GitHub Actions", summary: `Checking ${job.headSha.slice(0, 12)} in [workflow run ${c.run_id}](${this.runUrl(repo, c.run_id)}).` } }).catch(() => {});
    return { kind: "check", message: `check #${prNumber} at ${job.headSha.slice(0, 12)}`, runId: job.id, runSecret: secret, repo, prNumber, baseSha: job.baseSha, baseRef: job.baseRef, headSha: job.headSha, headRef: job.headRef };
  }

  private async deleteBranch(job: { installationId: number; repo: string }, branch: string): Promise<void> {
    await this.svc.app.asInstallation(job.installationId, "DELETE", `/repos/${job.repo}/git/refs/heads/${branch}`).catch((e) => this.log(`could not delete ${branch}: ${(e as Error).message}`));
  }

  private async planVerify(c: ActionsClaims, installationId: number): Promise<Plan> {
    const branch = c.ref.slice("refs/heads/".length);
    const id = branch.slice(REPAIR_BRANCH_PREFIX.length);
    const job = this.store.job(id);
    if (!job || job.kind !== "repair" || job.runner !== "cloud" || job.repo.toLowerCase() !== c.repository.toLowerCase() || job.installationId !== installationId) return { kind: "none", message: `${branch} does not belong to a pending Crashpad repair` };
    if (job.status !== "leased" || !["launched", "verifying"].includes(job.cloud?.phase ?? "")) return { kind: "none", message: `repair ${id} is ${job.status}; this push is ignored` };
    const repo = job.repo;
    const pr = await this.svc.app.asInstallation<any>(installationId, "GET", `/repos/${repo}/pulls/${job.prNumber}`);
    if (pr.state !== "open" || pr.head.sha !== job.headSha) {
      this.store.update(job, { status: "superseded", supersededBy: pr.head.sha, cloud: { ...job.cloud, phase: "done" } });
      await this.svc.updateCheckRunFor(job, { status: "completed", conclusion: "cancelled", output: { title: "Stale: the pull request moved on", summary: `The proposal on \`${branch}\` was for ${job.headSha.slice(0, 8)}; the pull request is now ${pr.state === "open" ? `at ${pr.head.sha.slice(0, 8)}` : pr.state}. It was not verified or published.` } }).catch(() => {});
      await this.deleteBranch(job, branch);
      return { kind: "none", message: "the pull request moved on; the proposal is stale" };
    }
    const cmp = await this.svc.app.asInstallation<{ status: string; behind_by: number; ahead_by: number; files?: Array<{ filename: string }>; commits: Array<{ sha: string; commit: { message: string } }> }>(installationId, "GET", `/repos/${repo}/compare/${job.headSha}...${c.sha}`);
    const reject = async (why: string) => {
      this.store.update(job, { status: "completed", result: { exitCode: 1, headline: `Proposal rejected: ${why}`.slice(0, 250) }, cloud: { ...job.cloud, phase: "done", proposalSha: c.sha } });
      await this.svc.updateCheckRunFor(job, { status: "completed", conclusion: "neutral", completed_at: new Date().toISOString(), output: { title: "Repair proposal rejected", summary: `The Claude task pushed \`${branch}\` (${c.sha.slice(0, 12)}), but ${why}. Nothing was published.` } }).catch(() => {});
      await this.deleteBranch(job, branch);
      return { kind: "none" as const, message: why };
    };
    if (cmp.status !== "ahead" || cmp.behind_by !== 0) return reject(`it does not build on the failing commit ${job.headSha.slice(0, 12)} (compare status ${cmp.status})`);
    if ((cmp.files ?? []).some((f) => f.filename.startsWith(".github/"))) return reject("it changes files under .github/ (CI configuration), so its own workflow run cannot be trusted");
    const message = cmp.commits.map((x) => x.commit.message).join("\n\n").slice(0, 4000);
    const { secret, hash } = newSecret();
    this.store.update(job, { leasedBy: `actions:${c.run_id}`, leaseExpires: Date.now() + RUN_TIMEOUT_MS, cloud: { ...job.cloud, phase: "verifying", proposalSha: c.sha, proposalMessage: message, actionsRunId: c.run_id, runSecretHash: hash } });
    await this.svc.updateCheckRunFor(job, { status: "in_progress", details_url: this.runUrl(repo, c.run_id), output: { title: "Verifying the Claude task's proposal", summary: `The task pushed \`${branch}\` (${c.sha.slice(0, 12)}). Crashpad is verifying it independently against the original expectations in [workflow run ${c.run_id}](${this.runUrl(repo, c.run_id)}).` } }).catch(() => {});
    return { kind: "verify", message: `verify the proposal ${c.sha.slice(0, 12)} for #${job.prNumber}`, runId: job.id, runSecret: secret, repo, prNumber: job.prNumber, baseSha: job.baseSha, baseRef: job.baseRef, headSha: job.headSha, headRef: job.headRef, proposalSha: c.sha };
  }

  /** A workflow run reports. It must hold the secret handed out with its plan, for a job still leased to it. */
  async report(body: { runId?: string; runSecret?: string; exitCode?: number; headline?: string; markdown?: string; annotations?: any[]; testCommands?: string[]; verified?: boolean; reason?: string; changedFiles?: string[] }): Promise<object> {
    const job = body.runId ? this.store.job(String(body.runId)) : null;
    if (!job || job.runner !== "cloud" || !sameHash(job.cloud?.runSecretHash, hashToken(String(body.runSecret ?? "")))) throw new CloudHttpError(401, "unknown run or wrong run secret");
    if (job.status !== "leased") throw new CloudHttpError(409, `job is ${job.status}${job.supersededBy ? ` (superseded by ${job.supersededBy.slice(0, 8)})` : ""}; result discarded`);
    const exitCode = Number(body.exitCode);
    if (![0, 1, 2].includes(exitCode)) throw new CloudHttpError(400, "exitCode must be 0, 1 or 2");
    const headline = String(body.headline ?? "").slice(0, 250) || "Crashpad";
    const markdown = String(body.markdown ?? "");
    // The secret works once; it is restored only if publishing fails, so the run can still report that.
    const secretHash = job.cloud?.runSecretHash;
    this.store.update(job, { cloud: { ...job.cloud, runSecretHash: undefined } });
    const restore = (err: unknown) => {
      if (job.status === "leased") this.store.update(job, { cloud: { ...job.cloud, runSecretHash: secretHash } });
      throw err;
    };
    const pol = this.store.policy(job.repo);
    if (pol?.cloud && !pol.cloud.firstReport) this.store.setCloud(job.repo, { ...pol.cloud, firstReport: { at: new Date().toISOString(), actionsRunId: job.cloud?.actionsRunId ?? "", sha: job.headSha } }, pol.repair);
    if (job.kind === "check") {
      this.store.update(job, { cloud: { ...job.cloud, reportMarkdown: markdown.slice(0, 60_000), testCommands: (body.testCommands ?? []).map(String).slice(0, 20) } });
      return this.svc.completeJob(job, { exitCode, headline, markdown, annotations: body.annotations ?? [] }).catch(restore);
    }
    return this.finishVerification(job, { exitCode, headline, markdown, verified: body.verified === true && exitCode === 0, reason: String(body.reason ?? headline) }).catch(restore);
  }

  private async finishVerification(job: Job, r: { exitCode: number; headline: string; markdown: string; verified: boolean; reason: string }): Promise<object> {
    const branch = job.cloud?.branch ?? `${REPAIR_BRANCH_PREFIX}${job.id}`;
    const claudeSaid = job.cloud?.proposalMessage ? `\n\n<details><summary>The Claude task's own commit message (its statement, not evidence)</summary>\n\n\`\`\`\n${job.cloud.proposalMessage.replace(/```/g, "ʼʼʼ")}\n\`\`\`\n</details>` : "";
    const clip = (s: string) => (s.length > MAX_SUMMARY - 3000 ? `${s.slice(0, MAX_SUMMARY - 3100)}\n\n…truncated` : s);
    if (!r.verified) {
      this.store.update(job, { status: "completed", result: { exitCode: r.exitCode || 1, headline: `Proposal not verified: ${r.reason}`.slice(0, 250) }, cloud: { ...job.cloud, phase: "done" } });
      await this.svc.updateCheckRunFor(job, { status: "completed", conclusion: "neutral", completed_at: new Date().toISOString(), output: { title: "The Claude task's proposal did not pass verification", summary: clip(`**Not verified:** ${r.reason}\n\nNothing was published.${claudeSaid}\n\n${r.markdown}`) } }).catch(() => {});
      await this.deleteBranch(job, branch);
      return { ok: true, published: false };
    }
    const pub = await this.publish(job, r, claudeSaid);
    await this.deleteBranch(job, branch);
    return { ok: true, published: !!pub.prUrl, ...pub };
  }

  private async publish(job: Job, r: { headline: string; markdown: string; reason: string }, claudeSaid: string): Promise<{ prUrl: string | null; message: string }> {
    const gh = <T>(m: string, p: string, b?: unknown) => this.svc.app.asInstallation<T>(job.installationId, m, p, b);
    const done = async (conclusion: string, title: string, summary: string, result: { exitCode: number; headline: string; prUrl?: string }) => {
      this.store.update(job, { status: "completed", result, cloud: { ...job.cloud, phase: "done" } });
      await this.svc.updateCheckRunFor(job, { status: "completed", conclusion, completed_at: new Date().toISOString(), output: { title, summary: summary.slice(0, MAX_SUMMARY) } }).catch(() => {});
    };
    const pr = await gh<any>("GET", `/repos/${job.repo}/pulls/${job.prNumber}`);
    if (pr.state !== "open" || pr.head.sha !== job.headSha) {
      this.store.update(job, { status: "superseded", supersededBy: pr.head.sha, cloud: { ...job.cloud, phase: "done" } });
      await this.svc.updateCheckRunFor(job, { status: "completed", conclusion: "cancelled", output: { title: "Verified, but stale", summary: `The proposal was verified for ${job.headSha.slice(0, 8)}, but the pull request is now ${pr.state === "open" ? `at ${pr.head.sha.slice(0, 8)}` : pr.state}. Nothing was published.` } }).catch(() => {});
      return { prUrl: null, message: "stale: the pull request moved on" };
    }
    const proposal = await gh<{ tree: { sha: string } }>("GET", `/repos/${job.repo}/git/commits/${job.cloud!.proposalSha}`);
    const first = (job.cloud?.proposalMessage ?? "").split("\n")[0]!.trim().slice(0, 100);
    const title = `Crashpad repair for #${job.prNumber}${first ? `: ${first}` : ""}`.slice(0, 200);
    const commit = await gh<{ sha: string }>("POST", `/repos/${job.repo}/git/commits`, {
      message: `${title}\n\nProposed by the owner's Claude cloud task; verified by Crashpad against ${job.baseRef}.\nCrashpad-Repair: ${job.id}`,
      tree: proposal.tree.sha,
      parents: [job.headSha],
    });
    const safe = job.headRef.replace(/[^A-Za-z0-9._-]+/g, "-").slice(0, 60);
    const fixBranch = `${FIX_BRANCH_PREFIX}${safe}-${job.headSha.slice(0, 8)}`;
    try {
      await gh("POST", `/repos/${job.repo}/git/refs`, { ref: `refs/heads/${fixBranch}`, sha: commit.sha });
      this.store.update(job, { fixBranch });
    } catch (err) {
      const msg = err instanceof GitHubHttpError && err.status === 422 ? `branch ${fixBranch} already exists; refusing to overwrite it (no force pushes)` : (err as Error).message;
      await done("neutral", "Verified, but not published", `${msg}.${claudeSaid}`, { exitCode: 2, headline: `Verified, but not published: ${msg}`.slice(0, 250) });
      return { prUrl: null, message: msg };
    }
    const body = `Crashpad repair for #${job.prNumber} (\`${job.headRef}\` at ${job.headSha.slice(0, 12)}).

**How this was made:** the owner's Claude cloud task proposed a change on a \`claude/\` branch. Crashpad then verified that exact tree independently on this repository's GitHub Actions, against the **original expectations** of ${job.headSha.slice(0, 12)} and the baseline \`${job.baseRef}\`. The proposal was rejected if it touched tests, check manifests, Crashpad configuration, existing migrations, CI files or package.json scripts. This commit has the verified tree, re-created on the failing commit.

**Verification:** ${r.reason}
${claudeSaid}

<details><summary>Verification report</summary>

${r.markdown.slice(0, 40_000)}
</details>

This pull request is a draft. Review it before merging. Crashpad checks it, but never repairs it (loop prevention).`;
    let prUrl: string | null = null;
    let message: string;
    try {
      const created = await gh<{ number: number; html_url: string }>("POST", `/repos/${job.repo}/pulls`, { title, body, head: fixBranch, base: job.headRef, draft: true });
      prUrl = created.html_url;
      message = `opened draft PR #${created.number}`;
    } catch (err) {
      message = `branch ${fixBranch} was created (commit ${commit.sha.slice(0, 12)}) but opening the pull request failed: ${(err as Error).message}`;
    }
    await done("success", prUrl ? "Verified fix opened as a draft PR" : "Verified; branch created", `${message}${prUrl ? `: ${prUrl}` : ""}\n\n**Verification:** ${r.reason}${claudeSaid}`, { exitCode: 0, headline: prUrl ? "Verified fix opened as a draft PR" : message.slice(0, 250), ...(prUrl ? { prUrl } : {}) });
    this.log(`cloud repair ${job.id}: ${message}`);
    return { prUrl, message };
  }

  // ---------------------------------------------------------------- repair launch

  /** Fire the owner's Claude task for a repair job that was just created. */
  async launchRepair(job: Job, check: Job): Promise<void> {
    const conn = this.connectionFor(job.repo);
    const branch = `${REPAIR_BRANCH_PREFIX}${job.id}`;
    const fail = async (title: string, message: string) => {
      this.store.update(job, { status: "failed", result: { exitCode: 2, headline: title }, cloud: { ...job.cloud, phase: "done", branch, launchFailed: true } });
      await this.svc.updateCheckRunFor(job, { status: "completed", conclusion: "neutral", completed_at: new Date().toISOString(), output: { title, summary: `${message}\n\nNo Claude session was started, so this does not count against the repair limit.` } }).catch(() => {});
    };
    if (!conn) return fail("No Claude task is connected", "Connect a Claude cloud task for this repository in Crashpad's setup page first.");
    const token = this.o.box.open(conn.token, `connection:${conn.id}`);
    if (!token) return fail("The Claude task's token cannot be read", "The service's encryption key changed, so the stored trigger token cannot be decrypted. Replace the token in Crashpad's setup page.");
    const text = repairPayload({ repository: job.repo, pullRequest: job.prNumber, branch, commit: job.headSha, baseCommit: job.baseSha, baseRef: job.baseRef, headRef: job.headRef, testCommands: check.cloud?.testCommands ?? [] }, check.cloud?.reportMarkdown ?? check.result?.headline ?? "");
    this.store.update(job, { status: "leased", leasedBy: "claude-task", leaseExpires: Date.now() + PROPOSAL_TIMEOUT_MS, attempts: 1, cloud: { ...job.cloud, phase: "launching", branch } });
    const r: FireResult = await fireRoutine({ triggerId: conn.triggerId, token, text, ...(this.o.anthropicApi ? { apiBase: this.o.anthropicApi } : {}), ...(this.o.fetchImpl ? { fetchImpl: this.o.fetchImpl } : {}) });
    if (!r.ok) {
      this.store.putConnection({ ...conn, lastError: { at: new Date().toISOString(), failure: r.failure, message: r.message } });
      return fail("Could not launch the Claude task", r.message);
    }
    this.store.update(job, { cloud: { ...job.cloud, phase: "launched", sessionUrl: r.sessionUrl, launchedAt: new Date().toISOString() } });
    await this.svc.updateCheckRunFor(job, {
      status: "in_progress",
      started_at: new Date().toISOString(),
      output: {
        title: "Claude task launched; waiting for its proposal",
        summary: `Your Claude cloud task started a session${r.sessionUrl ? ` ([open it](${r.sessionUrl}); visible only to the task's owner)` : ""}. It uses your Claude subscription usage.\n\nA launched session is not a repair. Crashpad waits for the task to push \`${branch}\`, verifies that change independently on GitHub Actions, and publishes a draft PR only if it passes. If nothing arrives within ${PROPOSAL_TIMEOUT_MS / 60_000} minutes, this repair is marked as having no proposal.`,
      },
    }).catch(() => {});
    this.log(`cloud repair ${job.id}: task launched for ${job.repo}#${job.prNumber}`);
  }

  // ---------------------------------------------------------------- connection test

  /** Fire the task with a handoff test: it must push an empty commit to a `claude/crashpad-handoff-…` branch. */
  async testConnection(conn: Connection, repo: string): Promise<Connection["test"]> {
    const installationId = this.installationFor(repo);
    if (installationId === null) throw new CloudHttpError(403, `${repo} is not in the Crashpad App's selection`);
    if (conn.test && !conn.test.handoffVerifiedAt && conn.test.launched && Date.now() - Date.parse(conn.test.at) < 2 * 60_000) throw new CloudHttpError(429, "A test was launched less than two minutes ago; wait for it to finish before launching another (each test uses subscription usage).");
    const token = this.o.box.open(conn.token, `connection:${conn.id}`);
    if (!token) throw new CloudHttpError(409, "The stored token cannot be decrypted (the service key changed). Replace the token.");
    const info = await this.svc.app.asInstallation<{ default_branch: string }>(installationId, "GET", `/repos/${repo}`);
    const ref = await this.svc.app.asInstallation<{ object: { sha: string } }>(installationId, "GET", `/repos/${repo}/git/ref/heads/${encodeURIComponent(info.default_branch)}`);
    const nonce = randomBytes(8).toString("hex");
    const branch = `${HANDOFF_BRANCH_PREFIX}${nonce}`;
    const r = await fireRoutine({ triggerId: conn.triggerId, token, text: handoffPayload({ repository: repo, branch, commit: ref.object.sha, nonce }), ...(this.o.anthropicApi ? { apiBase: this.o.anthropicApi } : {}), ...(this.o.fetchImpl ? { fetchImpl: this.o.fetchImpl } : {}) });
    const test: NonNullable<Connection["test"]> = r.ok
      ? { at: new Date().toISOString(), repo, branch, commit: ref.object.sha, nonce, launched: true, ...(r.sessionUrl ? { sessionUrl: r.sessionUrl } : {}), message: "Waiting for it to push the test branch (usually a few minutes)." }
      : { at: new Date().toISOString(), repo, branch, commit: ref.object.sha, nonce, launched: false, message: r.message };
    this.store.putConnection({ ...conn, test, ...(r.ok ? {} : { lastError: { at: test.at, failure: r.failure, message: r.message } }) });
    return test;
  }

  /** Look for the test branch on GitHub. Verified only if it is exactly one commit on the given commit naming the nonce. */
  async pollHandoff(conn: Connection): Promise<Connection["test"]> {
    const t = conn.test;
    if (!t || !t.launched || t.handoffVerifiedAt) return t;
    if (Date.now() - Date.parse(t.at) > HANDOFF_WAIT_MS) {
      if (!/no test branch/.test(t.message)) this.store.putConnection({ ...conn, test: { ...t, message: `No test branch arrived within ${HANDOFF_WAIT_MS / 60_000} minutes. Open the session to see what happened: check that the task includes ${t.repo} and that its instruction is Crashpad's.` } });
      return this.store.connection(conn.id)?.test;
    }
    const installationId = this.installationFor(t.repo);
    if (installationId === null) return t;
    const ref = await this.svc.app.asInstallation<{ object: { sha: string } }>(installationId, "GET", `/repos/${t.repo}/git/ref/heads/${t.branch}`).catch((e) => (e instanceof GitHubHttpError && e.status === 404 ? null : Promise.reject(e)));
    if (!ref) return t;
    const commit = await this.svc.app.asInstallation<{ message: string; parents: Array<{ sha: string }> }>(installationId, "GET", `/repos/${t.repo}/git/commits/${ref.object.sha}`);
    const ok = commit.message.includes(t.nonce) && commit.parents.length === 1 && commit.parents[0]!.sha === t.commit;
    const next = ok
      ? { ...t, handoffVerifiedAt: new Date().toISOString(), handoffSha: ref.object.sha, message: `Handoff verified: the task pushed ${t.branch} (${ref.object.sha.slice(0, 12)}) to ${t.repo}, and Crashpad read it from GitHub. The test branch was deleted.` }
      : { ...t, message: `The task pushed ${t.branch}, but not as instructed (expected one commit on ${t.commit.slice(0, 12)} naming the test id). Check that the task's instruction is Crashpad's, then test again.` };
    const verified = ok ? { ...(conn.verified ?? {}), [t.repo.toLowerCase()]: { at: next.handoffVerifiedAt!, sha: ref.object.sha, branch: t.branch } } : conn.verified;
    this.store.putConnection({ ...conn, test: next, ...(verified ? { verified } : {}) });
    await this.deleteBranch({ installationId, repo: t.repo }, t.branch);
    return next;
  }

  // ---------------------------------------------------------------- setup PR

  /** Open the setup pull request that adds the workflow. Never writes to the default branch. */
  /**
   * Turn cloud checks on without the App writing to the repository: return the exact
   * workflow file and a link to GitHub's new-file page with it filled in. The owner commits
   * it (directly or through their own pull request). The App needs no Workflows permission.
   */
  async enableManualWorkflow(repo: string, by: string, opts: { postgres: boolean; connectionId: string | null; webUrl: string }): Promise<{ path: string; content: string; newFileUrl: string; defaultBranch: string }> {
    const installationId = this.installationFor(repo);
    if (installationId === null) throw new CloudHttpError(403, `${repo} is not in the Crashpad App's selection`);
    if (!this.o.publicUrl || !this.o.crashpadCommit) throw new CloudHttpError(503, "The service does not know its public URL or deployed commit (CRASHPAD_PUBLIC_URL, RENDER_GIT_COMMIT/CRASHPAD_BUILD_COMMIT), so it cannot write a workflow that installs a known version of Crashpad");
    const content = workflowYaml({ serviceUrl: this.o.publicUrl, crashpadCommit: this.o.crashpadCommit, postgres: opts.postgres });
    const info = await this.svc.app.asInstallation<{ default_branch: string }>(installationId, "GET", `/repos/${repo}`);
    const prev = this.store.policy(repo);
    const cloud = { enabled: true, checkName: this.setupCheckName(prev?.cloud), ...(prev?.cloud?.docsSkip ? { docsSkip: prev.cloud.docsSkip } : {}), connectionId: prev?.cloud?.connectionId ?? opts.connectionId, enabledBy: by, enabledAt: new Date().toISOString(), manualWorkflow: { blobSha: gitBlobSha(content), at: new Date().toISOString(), normalizedSha256: normalizedHash(content) }, ...(prev?.cloud?.firstReport ? { firstReport: prev.cloud.firstReport } : {}), ...(prev?.cloud?.setupPr ? { setupPr: prev.cloud.setupPr } : {}) };
    this.store.setCloud(repo, cloud, this.svc.repoPolicy(repo));
    const newFileUrl = `${opts.webUrl.replace(/\/$/, "")}/${repo}/new/${encodeURIComponent(info.default_branch)}?filename=${encodeURIComponent(WORKFLOW_PATH)}&value=${encodeURIComponent(content)}`;
    this.log(`manual workflow handed to ${by} for ${repo}`);
    return { path: WORKFLOW_PATH, content, newFileUrl, defaultBranch: info.default_branch };
  }

  async openSetupPr(repo: string, by: string, opts: { postgres: boolean; connectionId: string | null }): Promise<{ number: number; url: string; existing: boolean }> {
    const installationId = this.installationFor(repo);
    if (installationId === null) throw new CloudHttpError(403, `${repo} is not in the Crashpad App's selection`);
    if (!this.o.publicUrl || !this.o.crashpadCommit) throw new CloudHttpError(503, "The service does not know its public URL or deployed commit (CRASHPAD_PUBLIC_URL, RENDER_GIT_COMMIT/CRASHPAD_BUILD_COMMIT), so it cannot write a workflow that pins them.");
    const prev = this.store.policy(repo);
    const cloud = { enabled: true, checkName: this.setupCheckName(prev?.cloud), ...(prev?.cloud?.docsSkip ? { docsSkip: prev.cloud.docsSkip } : {}), connectionId: opts.connectionId, enabledBy: by, enabledAt: new Date().toISOString(), ...(prev?.cloud?.firstReport ? { firstReport: prev.cloud.firstReport } : {}), ...(prev?.cloud?.setupPr ? { setupPr: prev.cloud.setupPr } : {}) };
    const gh = <T>(m: string, p: string, b?: unknown) => this.svc.app.asInstallation<T>(installationId, m, p, b);
    if (prev?.cloud?.setupPr) {
      const existing = await gh<{ state: string; merged_at: string | null }>("GET", `/repos/${repo}/pulls/${prev.cloud.setupPr.number}`).catch(() => null);
      if (existing?.state === "open") {
        this.store.setCloud(repo, cloud, this.svc.repoPolicy(repo));
        return { number: prev.cloud.setupPr.number, url: prev.cloud.setupPr.url, existing: true };
      }
    }
    const content = workflowYaml({ serviceUrl: this.o.publicUrl, crashpadCommit: this.o.crashpadCommit, postgres: opts.postgres });
    const info = await gh<{ default_branch: string }>("GET", `/repos/${repo}`);
    const base = await gh<{ object: { sha: string } }>("GET", `/repos/${repo}/git/ref/heads/${encodeURIComponent(info.default_branch)}`);
    const branch = SETUP_BRANCH;
    try {
      await gh("POST", `/repos/${repo}/git/refs`, { ref: `refs/heads/${branch}`, sha: base.object.sha });
    } catch (err) {
      if (!(err instanceof GitHubHttpError && err.status === 422)) throw this.permissionHint(err);
      // The branch exists from an earlier attempt; the file is written onto it below.
    }
    const existingFile = await gh<{ sha: string }>("GET", `/repos/${repo}/contents/${WORKFLOW_PATH}?ref=${encodeURIComponent(branch)}`).catch(() => null);
    try {
      await gh("PUT", `/repos/${repo}/contents/${WORKFLOW_PATH}`, { message: "Add Crashpad cloud checks", content: Buffer.from(content).toString("base64"), branch, ...(existingFile ? { sha: existingFile.sha } : {}) });
    } catch (err) {
      throw this.permissionHint(err);
    }
    const body = `This adds one file, \`${WORKFLOW_PATH}\`, so Crashpad can check pull requests **without your computer running**.

**What it does**
- For each pull request, it runs Crashpad's checks on this repository's own GitHub Actions runners${opts.postgres ? ", with a disposable PostgreSQL 16 service container" : ""}, and reports the result to Crashpad (${this.o.publicUrl}), which shows it as the **${this.setupCheckName(prev?.cloud)}** check.
- When you press **Repair with Claude** on a failing check, your connected Claude cloud task proposes a fix on a \`${REPAIR_BRANCH_PREFIX}…\` branch. This workflow verifies that proposal independently against the original expectations; only a verified fix becomes a draft pull request.

**What it does not do**
- It stores no secrets. It proves which repository it runs in with GitHub's short-lived OIDC token (\`id-token: write\`) and only reads the repository (\`contents: read\`).
- It does not run for pull requests from forks (GitHub does not issue OIDC tokens to them).
- Ordinary checks do not use Claude. Repairs use your Claude subscription usage only when you request one (automatic repair is off unless you turn it on).

It runs Crashpad pinned at commit \`${this.o.crashpadCommit.slice(0, 12)}\`. Crashpad does not trust results from a pull request that changes this file. Review it and merge it when you are ready. Nothing is written to \`${info.default_branch}\` until you do.`;
    let pr: { number: number; html_url: string };
    try {
      pr = await gh<{ number: number; html_url: string }>("POST", `/repos/${repo}/pulls`, { title: "Add Crashpad cloud checks", body, head: branch, base: info.default_branch, draft: false });
    } catch (err) {
      throw this.permissionHint(err);
    }
    this.store.setCloud(repo, { ...cloud, setupPr: { number: pr.number, url: pr.html_url, blobSha: gitBlobSha(content), branch } }, this.svc.repoPolicy(repo));
    this.log(`setup PR #${pr.number} opened for ${repo} by ${by}`);
    return { number: pr.number, url: pr.html_url, existing: false };
  }

  private permissionHint(err: unknown): Error {
    if (err instanceof GitHubHttpError && (err.status === 403 || err.status === 404) && /workflow/i.test(err.message)) {
      return new CloudHttpError(403, "GitHub refused to add the workflow file: the Crashpad App needs the repository permission \"Workflows: Read and write\". Add it in the App's settings (Permissions & events), then accept the updated permissions on the installation, and try again.");
    }
    if (err instanceof GitHubHttpError && err.status === 403) return new CloudHttpError(403, `GitHub refused: ${err.message}`);
    return err as Error;
  }

  // ---------------------------------------------------------------- timeouts

  async sweep(): Promise<void> {
    const now = Date.now();
    for (const j of this.store.jobs()) {
      if (j.runner !== "cloud" || j.status !== "leased" || j.leaseExpires === null || j.leaseExpires > now) continue;
      if (j.kind === "repair" && j.cloud?.phase === "launched") {
        this.store.update(j, { status: "completed", result: { exitCode: 2, headline: "No proposal arrived from the Claude task" }, cloud: { ...j.cloud, phase: "done" } });
        await this.svc.updateCheckRunFor(j, { status: "completed", conclusion: "neutral", completed_at: new Date().toISOString(), output: { title: "No proposal arrived from the Claude task", summary: `The task was launched${j.cloud.sessionUrl ? ` ([session](${j.cloud.sessionUrl}))` : ""}, but no \`${j.cloud.branch}\` branch was pushed within ${PROPOSAL_TIMEOUT_MS / 60_000} minutes. The session may have hit a usage limit, been stopped, or lacked access to this repository. Nothing was published.` } }).catch(() => {});
      } else {
        this.store.update(j, { status: "failed", result: { exitCode: 2, headline: "The workflow run did not report" }, cloud: { ...j.cloud, phase: j.kind === "repair" ? "done" : j.cloud?.phase } });
        await this.svc.updateCheckRunFor(j, { status: "completed", conclusion: "failure", completed_at: new Date().toISOString(), output: { title: "The Crashpad workflow run did not report", summary: `Workflow run ${j.cloud?.actionsRunId ?? "?"} took the job but did not report within ${RUN_TIMEOUT_MS / 60_000} minutes. Nothing was verified. Re-run the workflow to try again.` } }).catch(() => {});
      }
    }
    for (const c of this.store.connections()) if (c.test?.launched && !c.test.handoffVerifiedAt) await this.pollHandoff(c).catch(() => {});
  }
}

/** sha256 of a text with CRLF normalized and trailing whitespace at the end removed. */
export function normalizedHash(text: string): string {
  return createHash("sha256").update(text.replace(/\r\n/g, "\n").replace(/\s+$/, "")).digest("hex");
}
