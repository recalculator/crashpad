import { createHmac, createSign, generateKeyPairSync, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { cloudRun } from "../../src/cloud/runner.ts";
import { OidcVerifier } from "../../src/cloud/oidc.ts";
import { REPAIR_BRANCH_PREFIX } from "../../src/cloud/routine.ts";
import { SETUP_BRANCH, WORKFLOW_PATH } from "../../src/cloud/workflow.ts";
import { git, gitOut } from "../../src/git.ts";
import { SKIPPED_TITLE } from "../../src/cloud/relevance.ts";
import { CHECK_NAME, CrashpadService, PRODUCT_CHECK_NAME, REPAIR_CHECK_NAME } from "../../src/service/server.ts";
import { DB_URL, tempDir } from "../helpers/project.ts";
import { FakeGitHubServer } from "../helpers/fake-github-server.ts";
import { buildScenarioRepo, loadScenarios, NOTES_API, NOTES_SCENARIOS } from "../helpers/scenario.ts";

/**
 * The cloud path end to end on this machine.
 * REAL: the Crashpad service over HTTP (wizard API, sessions, encryption, OIDC signature
 * checks), the `crashpad cloud run` runner, Git (a bare repository stands in for GitHub's
 * storage), PostgreSQL, the notes-api app processes, discovery and verification.
 * FAKE: GitHub's REST API and OAuth (test/helpers/fake-github-server.ts), GitHub Actions'
 * OIDC issuer (a test key), and Anthropic's routine trigger endpoint. The "Claude session"
 * is scripted by the test: it pushes the commits a session would push. Nothing here talks
 * to github.com or api.anthropic.com.
 */

const SECRET = "webhook-secret-for-tests";
const REPO = "acme/notes";
const PUBLIC = "https://crashpad.example.test";
const ANTHROPIC = "https://anthropic.example.test";
const TRIGGER = "https://api.anthropic.com/v1/claude_code/routines/trig_01ABCDEFGHJKLMNOPQRSTUVW/fire";
const TASK_TOKEN = `sk-ant-oat01-${"x".repeat(40)}`;
const OWNER_CHECK_REMOVED = 'if (!note) return send(res, 404, { error: "not found" });';
const OWNER_CHECK = 'if (!note || (String(note.owner_id) !== user.id && user.role !== "admin")) return send(res, 404, { error: "not found" });';

let gh: FakeGitHubServer;
let svc: CrashpadService;
let svcUrl: string;
let bare: string;
let main: string;
let headSha: string;
let dataFile: string;
let appKey: string;
let delivery = 0;
let runId = 1000;
const oidcKey = generateKeyPairSync("rsa", { modulusLength: 2048 });
const jwk = { ...oidcKey.publicKey.export({ format: "jwk" }), kid: "test-key", alg: "RS256", use: "sig" };
const fires: Array<{ url: string; headers: Record<string, string>; text: string }> = [];
let fireResponse: { status: number; body: unknown; headers?: Record<string, string> } = { status: 200, body: null };

function signOidc(claims: Record<string, unknown>, key = oidcKey.privateKey): string {
  const now = Math.floor(Date.now() / 1000);
  const h = Buffer.from(JSON.stringify({ alg: "RS256", kid: "test-key", typ: "JWT" })).toString("base64url");
  const p = Buffer.from(JSON.stringify({ iss: "https://token.actions.githubusercontent.com", aud: PUBLIC, iat: now, nbf: now, exp: now + 300, repository: REPO, repository_id: "1", repository_owner: "acme", run_id: String(++runId), workflow_ref: `${REPO}/.github/workflows/crashpad.yml@refs/heads/main`, ...claims })).toString("base64url");
  return `${h}.${p}.${createSign("RSA-SHA256").update(`${h}.${p}`).sign(key).toString("base64url")}`;
}

const fakeFetch: typeof fetch = async (input, init) => {
  const url = String(input instanceof Request ? input.url : input);
  if (url.startsWith("https://jwks.example.test")) return new Response(JSON.stringify({ keys: [jwk] }), { status: 200 });
  if (url.startsWith(ANTHROPIC)) {
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    fires.push({ url, headers, text: JSON.parse(String(init?.body)).text });
    const n = fires.length;
    const body = fireResponse.body ?? { type: "routine_fire", claude_code_session_id: `session_${n}`, claude_code_session_url: `https://claude.ai/code/session_${n}` };
    return new Response(JSON.stringify(body), { status: fireResponse.status, headers: fireResponse.headers ?? {} });
  }
  return fetch(input, init);
};

async function hook(event: string, payload: object) {
  const body = JSON.stringify(payload);
  const sig = `sha256=${createHmac("sha256", SECRET).update(body).digest("hex")}`;
  const res = await fetch(`${svcUrl}/github/webhook`, { method: "POST", headers: { "x-github-event": event, "x-hub-signature-256": sig, "x-github-delivery": `c${++delivery}`, "content-type": "application/json" }, body });
  return { status: res.status, body: (await res.json()) as any };
}

function prPayload(n: number, sha: string, ref: string, o: { login?: string; type?: string; association?: string; fork?: boolean; base?: string } = {}) {
  return {
    action: "opened",
    number: n,
    installation: { id: 7 },
    repository: { full_name: REPO },
    sender: { login: o.login ?? "maintainer" },
    pull_request: { number: n, head: { sha, ref, repo: { full_name: o.fork ? "stranger/notes" : REPO } }, base: { sha: o.base ?? main, ref: "main", repo: { full_name: REPO } }, user: { login: o.login ?? "maintainer", type: o.type ?? "User" }, author_association: o.association ?? "OWNER" },
  };
}

function openPr(n: number, ref: string, sha: string, base = main) {
  gh.prState.set(`${REPO}#${n}`, { head: { sha, ref, repo: { full_name: REPO } }, base: { sha: base, ref: "main", repo: { full_name: REPO } }, state: "open" });
}

/** Run `crashpad cloud run` as the workflow would, in a fresh checkout of the bare repository. */
async function workflowRun(event: object, claims: Record<string, unknown>): Promise<{ exit: number; log: string[] }> {
  const dir = path.join(tempDir(), "checkout");
  await git(path.dirname(dir), ["clone", "-q", "--no-checkout", bare, dir]);
  await git(dir, ["fetch", "-q", "origin", "+refs/heads/*:refs/remotes/origin/*"]);
  const eventFile = path.join(tempDir(), "event.json");
  fs.writeFileSync(eventFile, JSON.stringify(event));
  const env: NodeJS.ProcessEnv = { GITHUB_EVENT_PATH: eventFile, GITHUB_WORKSPACE: dir, DATABASE_URL: DB_URL, ACTIONS_ID_TOKEN_REQUEST_URL: "https://example.invalid?x=1", ACTIONS_ID_TOKEN_REQUEST_TOKEN: "t", RUNNER_TEMP: tempDir() };
  const log: string[] = [];
  const exit = await cloudRun({ service: svcUrl, env, log: (m) => log.push(m), token: async () => signOidc(claims) });
  // The OIDC request credentials are gone before any repository code could run.
  expect(env.ACTIONS_ID_TOKEN_REQUEST_TOKEN).toBeUndefined();
  return { exit, log };
}

const prRun = (n: number) => workflowRun({ pull_request: { number: n, head: { repo: { full_name: REPO } }, base: { repo: { full_name: REPO } } } }, { event_name: "pull_request", ref: `refs/pull/${n}/merge`, sha: "f".repeat(40) });
const pushRun = async (branch: string) => workflowRun({ ref: `refs/heads/${branch}` }, { event_name: "push", ref: `refs/heads/${branch}`, sha: await gitOut(bare, ["rev-parse", `refs/heads/${branch}`]) });

/** What a Claude session does: commit on top of `commit` and push `branch` to "GitHub". */
async function sessionPush(branch: string, commit: string, edit: (dir: string) => void, message: string, allowEmpty = false): Promise<string> {
  const dir = path.join(tempDir(), "session");
  await git(path.dirname(dir), ["clone", "-q", bare, dir]);
  await git(dir, ["checkout", "-q", "-B", branch, commit]);
  edit(dir);
  const env = { GIT_AUTHOR_NAME: "Claude", GIT_AUTHOR_EMAIL: "noreply@anthropic.com", GIT_COMMITTER_NAME: "Claude", GIT_COMMITTER_EMAIL: "noreply@anthropic.com" };
  await git(dir, ["add", "-A"], { env });
  await git(dir, ["commit", "-q", ...(allowEmpty ? ["--allow-empty"] : []), "-m", message], { env });
  await git(dir, ["push", "-q", "origin", branch]);
  return gitOut(dir, ["rev-parse", "HEAD"]);
}

/** A browser: keeps the session cookie and sends the CSRF token like the wizard page does. */
class Browser {
  cookie = "";
  csrf = "";
  async req(method: string, p: string, body?: unknown, opts: { csrf?: boolean } = {}) {
    const res = await fetch(`${svcUrl}${p}`, { method, redirect: "manual", headers: { ...(this.cookie ? { cookie: this.cookie } : {}), ...(body !== undefined ? { "content-type": "application/json" } : {}), ...(opts.csrf === false ? {} : { "x-crashpad-csrf": this.csrf }) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    const sc = res.headers.get("set-cookie");
    if (sc) this.cookie = sc.split(";")[0]!;
    const text = await res.text();
    let json: any = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    return { status: res.status, json, text, headers: res.headers };
  }
  async state() {
    const r = await this.req("GET", "/api/onboarding/state");
    this.csrf = r.json.csrf;
    return r.json;
  }
}

function startService(): Promise<void> {
  svc = new CrashpadService({
    appId: gh.appId,
    privateKeyPem: appKey,
    webhookSecret: SECRET,
    apiUrl: gh.url,
    webUrl: gh.url,
    clientId: gh.clientId,
    clientSecret: "fake-client-secret",
    appSlug: gh.slug,
    dataFile,
    publicUrl: PUBLIC,
    crashpadCommit: "c".repeat(40),
    oidc: new OidcVerifier({ audience: PUBLIC, jwksUrl: "https://jwks.example.test/keys", fetchImpl: fakeFetch }),
    anthropicApi: ANTHROPIC,
    fetchImpl: fakeFetch,
  });
  return svc.listen(0).then((port) => {
    svcUrl = `http://127.0.0.1:${port}`;
  });
}

const browser = new Browser();
let repairJobId = "";
let fixPrHead = "";

beforeAll(async () => {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, publicKeyEncoding: { type: "spki", format: "pem" }, privateKeyEncoding: { type: "pkcs8", format: "pem" } });
  appKey = privateKey;
  gh = new FakeGitHubServer(publicKey);
  await gh.start();
  const s = loadScenarios(NOTES_SCENARIOS).find((x) => x.name === "n05-permission-regression")!;
  const work = buildScenarioRepo(s, tempDir(), NOTES_API);
  bare = path.join(tempDir(), "notes.git");
  await git(path.dirname(bare), ["init", "-q", "--bare", bare]);
  await git(bare, ["symbolic-ref", "HEAD", "refs/heads/main"]);
  await git(work, ["push", "-q", bare, "main", "change"]);
  main = await gitOut(bare, ["rev-parse", "main"]);
  headSha = await gitOut(bare, ["rev-parse", "change"]);
  gh.bareRepos.set(REPO, bare);
  gh.permissions.set("maintainer", "admin");
  gh.permissions.set("reader", "read");
  gh.users.set("maintainer", { id: 1, login: "maintainer", installations: [7] });
  gh.installationRepos.set(7, [REPO]);
  dataFile = path.join(tempDir(), "state.json");
  await startService();
});

afterAll(async () => {
  await svc?.close();
  await gh?.stop();
});

describe("cloud onboarding wizard (fake GitHub and Anthropic endpoints; real service)", () => {
  it("serves the wizard with a session cookie and a strict content security policy", async () => {
    const r = await browser.req("GET", "/setup");
    expect(r.status).toBe(200);
    expect(r.text).toContain("<script src=\"/setup/app.js\"");
    expect(r.headers.get("content-security-policy")).toContain("script-src 'self'");
    expect(r.headers.get("set-cookie")).toMatch(/crashpad_session=.*HttpOnly; SameSite=Lax/);
    expect(browser.cookie).toMatch(/^crashpad_session=/);
    const st = await browser.state();
    expect(st).toMatchObject({ signedIn: false, signInMethod: "redirect" });
    expect(st.taskInstruction).toContain("claude/crashpad-(repair|handoff)-");
  });

  it("serves the logo icons without creating sessions, and shows the beta copy and logo", async () => {
    const svg = await fetch(`${svcUrl}/favicon.svg`);
    expect(svg.headers.get("content-type")).toBe("image/svg+xml");
    expect(svg.headers.get("set-cookie")).toBeNull();
    expect(await svg.text()).toContain('<use href="#l"');
    const ico = await fetch(`${svcUrl}/favicon.ico`);
    expect(ico.headers.get("content-type")).toBe("image/png");
    expect(Buffer.from(await ico.arrayBuffer()).subarray(1, 4).toString()).toBe("PNG");
    expect((await fetch(`${svcUrl}/setup/apple-touch-icon.png`)).status).toBe(200);
    const page = await (await fetch(`${svcUrl}/setup`)).text();
    expect(page).toContain("Catch regressions. Verify repairs.");
    expect(page).toContain('class="beta">Beta<');
    expect(page).toContain('<svg class="mark"');
    expect(page).toContain("Node.js and TypeScript");
    expect(page).not.toMatch(/style="/); // the CSP forbids inline style attributes
  });

  it("signs in with GitHub through the redirect flow, checking the OAuth state", async () => {
    const start = await browser.req("GET", "/auth/github/start");
    expect(start.status).toBe(302);
    const loc = new URL(start.headers.get("location")!);
    expect(loc.pathname).toBe("/login/oauth/authorize");
    expect(loc.searchParams.get("redirect_uri")).toBe(`${PUBLIC}/auth/github/callback`);
    gh.oauthCodes.set("code-1", "maintainer");
    expect((await browser.req("GET", `/auth/github/callback?code=code-1&state=wrong`)).headers.get("location")).toBe("/setup?error=signin-state");
    gh.oauthCodes.set("code-2", "maintainer");
    const before = browser.cookie;
    const cb = await browser.req("GET", `/auth/github/callback?code=code-2&state=${loc.searchParams.get("state")}`);
    expect(cb.headers.get("location")).toBe("/setup");
    // The session is replaced at sign-in; the old cookie is no longer valid.
    expect(browser.cookie).not.toBe(before);
    const stale = await fetch(`${svcUrl}/api/onboarding/state`, { headers: { cookie: before } }).then((r) => r.json() as Promise<{ signedIn: boolean }>);
    expect(stale.signedIn).toBe(false);
    const st = await browser.state();
    expect(st.signedIn).toBe(true);
    expect(st.user.login).toBe("maintainer");
    // The installation was found through the user's GitHub access (no webhook was delivered yet).
    expect(st.repos.map((r: any) => r.repo)).toEqual([REPO]);
    expect(fs.readFileSync(dataFile, "utf8")).not.toMatch(/ghu_fake_/);
  });

  it("refuses state changes without the CSRF token", async () => {
    expect((await browser.req("POST", "/api/onboarding/select", { repos: [REPO] }, { csrf: false })).status).toBe(403);
  });

  it("selects a repository and shows what Crashpad detects from its files", async () => {
    expect((await browser.req("POST", "/api/onboarding/select", { repos: [REPO, "acme/not-mine"] })).json.selected).toEqual([REPO]);
    const i = (await browser.req("POST", "/api/onboarding/inspect", { repo: REPO })).json;
    expect(i.supported).toBe(true);
    expect(i.areas.database).toBe("detected");
    expect(i.areas.config).toBe("detected");
    expect(i.postgres).toBe(true);
    expect(i.facts.length).toBeGreaterThan(0);
  });

  it("validates the task's trigger URL and token, and never returns or stores the token in plain text", async () => {
    expect((await browser.req("POST", "/api/onboarding/choice", { choice: "subscription" })).status).toBe(200);
    const bad = async (triggerUrl: string, token: string) => (await browser.req("POST", "/api/onboarding/connection", { triggerUrl, token })).json.error as string;
    expect(await bad("https://evil.example/v1/claude_code/routines/trig_01ABCDEFGH/fire", TASK_TOKEN)).toMatch(/not an Anthropic trigger URL/);
    expect(await bad("https://claude.ai/code/routines/abc", TASK_TOKEN)).toMatch(/task's page on claude\.ai/);
    expect(await bad("https://api.anthropic.com/v1/claude_code/routines/trig_01ABCDEFGH/fire?x=https://evil", TASK_TOKEN)).toMatch(/should look like/);
    expect(await bad(TRIGGER, "sk-ant-api03-abcdefghijklmnopqrstuvwxyz")).toMatch(/API key, not a task trigger token/);
    const ok = await browser.req("POST", "/api/onboarding/connection", { triggerUrl: TRIGGER, token: TASK_TOKEN });
    expect(ok.status).toBe(200);
    expect(JSON.stringify(ok.json)).not.toContain("sk-ant-oat01");
    const st = await browser.state();
    expect(st.connection.triggerId).toBe("trig_01ABCDEFGHJKLMNOPQRSTUVW");
    expect(JSON.stringify(st)).not.toContain("sk-ant-oat01");
    expect(fs.readFileSync(dataFile, "utf8")).not.toContain("sk-ant-oat01");
    expect(st.repos[0].checks.claude).toBe("connected-untested"); // the user's task, before the repo is set up
    expect(st.repos[0].ready).toBe(false);
  });

  it("names the missing GitHub App permission precisely, then opens a setup PR (never writing to main)", async () => {
    const denied = await browser.req("POST", "/api/onboarding/repos/setup", { repo: REPO });
    expect(denied.status).toBe(403);
    expect(denied.json.error).toMatch(/needs the repository permission "Workflows: Read and write"/);
    gh.installationPermissions = { ...gh.installationPermissions, workflows: "write" };
    const r = await browser.req("POST", "/api/onboarding/repos/setup", { repo: REPO });
    expect(r.status).toBe(200);
    const setup = gh.pulls.find((p) => p.head === SETUP_BRANCH)!;
    expect(setup).toMatchObject({ base: "main", title: "Add Crashpad cloud checks" });
    expect(setup.body).toContain("stores no secrets");
    expect(await gitOut(bare, ["rev-parse", "main"])).toBe(main);
    const yml = await gitOut(bare, ["show", `${SETUP_BRANCH}:${WORKFLOW_PATH}`]);
    expect(yml).toContain(`checkout --quiet --detach ${"c".repeat(40)}`);
    expect(yml).toContain("id-token: write");
    expect(yml).toContain("image: postgres:16");
    expect(yml).toContain(`CRASHPAD_SERVICE: ${PUBLIC}`);
    expect(yml).not.toMatch(/secrets\./);
    const st = await browser.state();
    expect(st.repos[0].checks).toMatchObject({ cloudEnabled: true, workflow: "setup-pr-open", execution: "not-verified", claude: "connected-untested" });
    expect(st.repos[0].ready).toBe(false);
  });

  it("resumes after leaving: the same progress after a service restart, and the token still decrypts", async () => {
    await svc.close();
    await startService();
    const st = await browser.state();
    expect(st.signedIn).toBe(true);
    expect(st.choice).toBe("subscription");
    expect(st.repos[0].selected).toBe(true);
    expect(st.repos[0].checks.workflow).toBe("setup-pr-open");
    expect(st.connection.triggerId).toBe("trig_01ABCDEFGHJKLMNOPQRSTUVW");
  });
});

describe("cloud checks on GitHub Actions (real runner, Git and PostgreSQL)", () => {
  it("runs the setup PR's own check: the first cloud report verifies repository execution", async () => {
    const setup = gh.pulls.find((p) => p.head === SETUP_BRANCH)!;
    const sha = await gitOut(bare, ["rev-parse", SETUP_BRANCH]);
    await hook("installation", { action: "created", installation: { id: 7, account: { login: "acme" }, repository_selection: "selected" }, repositories: [{ full_name: REPO }] });
    const h = await hook("pull_request", prPayload(setup.number, sha, SETUP_BRANCH, { login: `${gh.slug}[bot]`, type: "Bot", association: "NONE" }));
    expect(h.body.status).toBe("queued");
    expect(gh.run(PRODUCT_CHECK_NAME, sha)!.output?.title).toBe("Waiting for this repository's Crashpad workflow");
    const r = await prRun(setup.number);
    expect(r.exit).toBe(0);
    const run = gh.run(PRODUCT_CHECK_NAME, sha)!;
    expect(run.status).toBe("completed");
    // On failure, show the check's own report so a flaky result can be diagnosed.
    expect(run.conclusion, `${run.output?.title}\n${run.output?.summary}\n${r.log.join("\n")}`).toBe("success");
    expect(run.actions ?? []).toEqual([]); // Crashpad's own PR is never repaired
    expect(svc.store.policy(REPO)?.cloud?.firstReport?.sha).toBe(sha);
    // The owner merges it.
    await git(bare, ["update-ref", "refs/heads/main", sha]);
    const st = await browser.state();
    expect(st.repos[0].checks).toMatchObject({ workflow: "on-default-branch", execution: "verified", claude: "connected-untested" });
    // Ready for checks without any Claude verification; repairs are a separate readiness.
    expect(st.repos[0].ready).toBe(true);
    expect(st.repos[0].repairReady).toBe(false);
  });

  it("does not trust a PR that changes the Crashpad workflow", async () => {
    const sha = await sessionPush("tamper", headSha, (d) => {
      fs.mkdirSync(path.join(d, ".github/workflows"), { recursive: true });
      fs.writeFileSync(path.join(d, WORKFLOW_PATH), "name: fake\n");
    }, "Change the workflow");
    openPr(3, "tamper", sha);
    await hook("pull_request", prPayload(3, sha, "tamper"));
    const r = await prRun(3);
    expect(r.log.join("\n")).toMatch(/changes \.github\/workflows\/crashpad\.yml/);
    const run = gh.run(PRODUCT_CHECK_NAME, sha)!;
    expect(run.conclusion).toBe("failure");
    expect(run.output?.title).toMatch(/Not checked/);
  });

  it("skips fork PRs without running anything", async () => {
    const h = await hook("pull_request", prPayload(4, headSha, "change", { fork: true, association: "NONE" }));
    expect(h.body.status).toBe("completed");
    const run = gh.checkRuns.filter((c) => c.head_sha === headSha && c.name === PRODUCT_CHECK_NAME).at(-1)!;
    expect(run.conclusion).toBe("neutral");
    expect(run.output?.title).toMatch(/cloud checks do not run this pull request/);
  });

  it("checks a regression without Claude and offers a repair", async () => {
    openPr(1, "change", headSha);
    expect((await hook("pull_request", prPayload(1, headSha, "change"))).body.status).toBe("queued");
    const r = await prRun(1);
    expect(r.exit).toBe(0);
    const run = gh.checkRuns.filter((c) => c.head_sha === headSha && c.name === PRODUCT_CHECK_NAME && c.conclusion !== "neutral").at(-1)!;
    expect(run.conclusion).toBe("failure");
    expect(run.output?.summary).toContain("permissions:note-visible-to-owner-and-admin");
    expect(run.actions?.map((a) => a.identifier)).toEqual(["repair"]);
    expect(fires).toHaveLength(0); // ordinary checks never invoke Claude
    expect(svc.store.jobs().filter((j) => j.kind === "repair")).toHaveLength(0); // automatic repair is opt-in
  });

  it("names the check for a repository set up now \"Crashpad — Compatibility checks\", and the setup PR says so", async () => {
    expect(svc.store.policy(REPO)?.cloud?.checkName).toBe(PRODUCT_CHECK_NAME);
    expect(gh.pulls.find((p) => p.head === SETUP_BRANCH)!.body).toContain(`**${PRODUCT_CHECK_NAME}** check`);
    // One check for the result; the regression's findings are inside its summary, not separate checks.
    expect(new Set(gh.checkRuns.filter((c) => c.head_sha === headSha).map((c) => c.name))).toEqual(new Set([PRODUCT_CHECK_NAME]));
  });

  it("checks a Markdown-only pull request by default: skipping is never inferred from file types", async () => {
    expect(svc.store.policy(REPO)?.cloud?.docsSkip).toBeUndefined();
    const sha = await sessionPush("docs-only", main, (d) => {
      fs.writeFileSync(path.join(d, "README.md"), "# Notes API\n\nNow with more words.\n");
      fs.mkdirSync(path.join(d, "docs"), { recursive: true });
      fs.writeFileSync(path.join(d, "docs/usage.md"), "How to use it.\n");
    }, "Docs only");
    openPr(5, "docs-only", sha, main);
    await hook("pull_request", prPayload(5, sha, "docs-only"));
    const r = await prRun(5);
    expect(r.exit).toBe(0);
    const run = gh.run(PRODUCT_CHECK_NAME, sha)!;
    expect(run.output?.title).not.toBe(SKIPPED_TITLE);
    expect(run.conclusion, run.output?.summary).toBe("success"); // a full check ran and passed
    expect(run.output?.summary).toContain("Coverage");
  });

  it("lets only a repository admin opt in to documentation paths, stored on the service", async () => {
    gh.permissions.set("maintainer", "write");
    try {
      const denied = await browser.req("POST", "/api/onboarding/repos/settings", { repo: REPO, docsOnlyPaths: ["docs/", "README.md"] });
      expect(denied.status).toBe(403);
      expect(denied.json.error).toMatch(/only an admin/);
    } finally {
      gh.permissions.set("maintainer", "admin");
    }
    expect((await browser.req("POST", "/api/onboarding/repos/settings", { repo: REPO, docsOnlyPaths: ["docs/*.md"] })).status).toBe(400);
    const ok = await browser.req("POST", "/api/onboarding/repos/settings", { repo: REPO, docsOnlyPaths: ["docs/", "README.md", ""] });
    expect(ok.status).toBe(200);
    expect(svc.store.policy(REPO)?.cloud?.docsSkip).toMatchObject({ paths: ["README.md", "docs/"], setBy: "maintainer" });
    expect((await browser.state()).repos[0].docsOnlyPaths).toEqual(["README.md", "docs/"]);
  });

  it("skips a pull request entirely inside the opted-in paths, as neutral, and doesn't call it verified", async () => {
    const sha = await sessionPush("docs-only-2", main, (d) => {
      fs.mkdirSync(path.join(d, "docs"), { recursive: true });
      fs.writeFileSync(path.join(d, "docs/usage.md"), "How to use it, again.\n");
    }, "Docs only, again");
    openPr(7, "docs-only-2", sha, main);
    await hook("pull_request", prPayload(7, sha, "docs-only-2"));
    const before = svc.store.policy(REPO)?.cloud?.firstReport;
    const r = await prRun(7);
    expect(r.exit).toBe(0);
    expect(r.log.join("\n")).toContain(SKIPPED_TITLE);
    const run = gh.run(PRODUCT_CHECK_NAME, sha)!;
    expect(run.status).toBe("completed");
    expect(run.conclusion).toBe("neutral"); // never "success": nothing was verified
    expect(run.output?.title).toBe(SKIPPED_TITLE);
    expect(run.output?.summary).toContain("Nothing was verified");
    expect(run.output?.summary).toContain("`docs/usage.md`");
    expect(run.output?.summary).toContain("by maintainer; a pull request can't change them");
    expect(run.actions ?? []).toEqual([]);
    expect(r.log.join("\n")).not.toMatch(/baseline database|migration/i); // no database was built
    expect(svc.store.policy(REPO)?.cloud?.firstReport).toEqual(before);
  });

  it("checks a pull request that changes anything outside the opted-in paths", async () => {
    const sha = await sessionPush("docs-and-prompt", main, (d) => {
      fs.mkdirSync(path.join(d, "docs"), { recursive: true });
      fs.writeFileSync(path.join(d, "docs/usage.md"), "More words.\n");
      fs.mkdirSync(path.join(d, "prompts"), { recursive: true });
      fs.writeFileSync(path.join(d, "prompts/system.md"), "You are a notes assistant.\n"); // runtime Markdown
    }, "Docs and a runtime prompt");
    openPr(8, "docs-and-prompt", sha, main);
    await hook("pull_request", prPayload(8, sha, "docs-and-prompt"));
    await prRun(8);
    const run = gh.run(PRODUCT_CHECK_NAME, sha)!;
    expect(run.output?.title).not.toBe(SKIPPED_TITLE);
    expect(run.conclusion, run.output?.summary).toBe("success");
  });

  it("keeps the original \"Crashpad\" check name for a repository set up before the product name", async () => {
    const pol = svc.store.policy(REPO)!;
    const { checkName, ...legacy } = pol.cloud!;
    svc.store.setCloud(REPO, legacy, pol.repair);
    try {
      expect(svc.cloud.checkNameFor(REPO)).toBe(CHECK_NAME);
      const sha = await gitOut(bare, ["rev-parse", "docs-only"]);
      openPr(6, "docs-only", sha, main);
      await hook("pull_request", prPayload(6, sha, "docs-only"));
      await prRun(6);
      const legacyRun = gh.run(CHECK_NAME, sha)!;
      expect(legacyRun.conclusion).toBe("neutral");
      expect(legacyRun.output?.title).toBe(SKIPPED_TITLE);
      expect(gh.checkRuns.filter((c) => c.head_sha === sha && c.name === PRODUCT_CHECK_NAME)).toHaveLength(1); // only PR 5's
      // Opening the setup pull request again keeps the recorded (original) name.
      gh.installationPermissions = { ...gh.installationPermissions, workflows: "write" };
      await browser.req("POST", "/api/onboarding/repos/setup", { repo: REPO });
      expect(svc.store.policy(REPO)?.cloud?.checkName).toBe(CHECK_NAME);
      expect(svc.store.policy(REPO)?.cloud?.docsSkip?.paths).toEqual(["README.md", "docs/"]); // the owner's setting survives re-setup
    } finally {
      svc.store.setCloud(REPO, { ...svc.store.policy(REPO)!.cloud!, checkName }, pol.repair);
    }
  });

  it("rejects reports without the run's one-time secret, and wrong OIDC tokens", async () => {
    const job = svc.store.jobs().find((j) => j.kind === "check" && j.headSha === headSha && j.status === "completed" && j.runner === "cloud")!;
    const rep = await fetch(`${svcUrl}/api/cloud/report`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ runId: job.id, runSecret: "cpr_guess", exitCode: 0, headline: "all good" }) });
    expect(rep.status).toBe(401);
    const plan = (token: string) => fetch(`${svcUrl}/api/cloud/plan`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ oidc: token, prNumber: 1 }) }).then(async (r) => ({ status: r.status, body: (await r.json()) as any }));
    expect((await plan(signOidc({ event_name: "pull_request", ref: "refs/pull/1/merge", sha: headSha, aud: "https://other.example" }))).body.error).toMatch(/wrong audience/);
    expect((await plan(signOidc({ event_name: "pull_request", ref: "refs/pull/1/merge", sha: headSha }, generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey))).body.error).toMatch(/invalid signature/);
    expect((await plan(signOidc({ event_name: "pull_request", ref: "refs/pull/1/merge", sha: headSha, exp: 1000 }))).body.error).toMatch(/expired/);
    expect((await plan(signOidc({ event_name: "pull_request", ref: "refs/pull/1/merge", sha: headSha, repository: "acme/other" }))).body.message).toMatch(/not in the Crashpad App's repository selection/);
  });
});

describe("Claude connection test and cloud repair handoff (scripted session)", () => {
  it("distinguishes a launched test from a verified handoff", async () => {
    const r = await browser.req("POST", "/api/onboarding/connection/test", { repo: REPO });
    expect(r.status).toBe(200);
    expect(r.json.test).toMatchObject({ launched: true, sessionUrl: "https://claude.ai/code/session_1" });
    const f = fires[0]!;
    expect(f.url).toBe(`${ANTHROPIC}/v1/claude_code/routines/trig_01ABCDEFGHJKLMNOPQRSTUVW/fire`);
    expect(f.headers.authorization).toBe(`Bearer ${TASK_TOKEN}`);
    expect(f.headers["anthropic-version"]).toBe("2023-06-01");
    expect(f.headers["anthropic-beta"]).toBe("experimental-cc-routine-2026-04-01");
    const input = JSON.parse(f.text);
    expect(input).toMatchObject({ crashpad: 1, kind: "handoff-test", repository: REPO });
    let st = await browser.state();
    expect(st.repos[0].checks.claude).toBe("launched");
    expect(st.repos[0].ready).toBe(true);
    expect(st.repos[0].repairReady).toBe(false);
    // A second launch right away is refused (each one uses subscription usage).
    expect((await browser.req("POST", "/api/onboarding/connection/test", { repo: REPO })).status).toBe(429);
    // The session pushes the test branch as instructed.
    const pushed = await sessionPush(input.branch, input.commit, () => {}, `Crashpad handoff test ${input.nonce}`, true);
    st = await browser.state();
    expect(st.connection.test.handoffVerifiedAt).toBeTruthy();
    expect(st.connection.test.handoffSha).toBe(pushed);
    expect(gh.deletedRefs).toContain(`refs/heads/${input.branch}`);
    expect(st.repos[0].checks.claude).toBe("handoff-verified");
    expect(st.repos[0].ready).toBe(true);
    expect(st.repos[0].repairReady).toBe(true);
    // The handoff was tested on acme/notes only; another repository of the installation is not verified by it.
    gh.installationRepos.set(7, [REPO, "acme/other"]);
    gh.bareRepos.set("acme/other", bare);
    await svc.reconcileInstallation(7, { force: true });
    const other = (await browser.state()).repos.find((r: any) => r.repo === "acme/other");
    expect(other.checks.claude).toBe("connected-untested");
    expect(other.repairReady).toBe(false);
    // Testing the second repository verifies it too, and the first stays verified.
    const second = await browser.req("POST", "/api/onboarding/connection/test", { repo: "acme/other" });
    expect(second.status).toBe(200);
    const input2 = JSON.parse(fires.at(-1)!.text);
    expect(input2.repository).toBe("acme/other");
    await sessionPush(input2.branch, input2.commit, () => {}, `Crashpad handoff test ${input2.nonce}`, true);
    const both = await browser.state();
    expect(both.repos.find((r: any) => r.repo === "acme/other").checks.claude).toBe("handoff-verified");
    expect(both.repos.find((r: any) => r.repo === REPO).checks.claude).toBe("handoff-verified");
    expect(Object.keys(both.connection.verified).sort()).toEqual(["acme/notes", "acme/other"]);
    gh.installationRepos.set(7, [REPO]);
    await svc.reconcileInstallation(7, { force: true });
  });

  it("launches the task only on a writer's request, with the exact commit, baseline and report", async () => {
    const run = gh.checkRuns.filter((c) => c.head_sha === headSha && c.name === PRODUCT_CHECK_NAME && c.actions?.length).at(-1)!;
    const action = (login: string) => hook("check_run", { action: "requested_action", installation: { id: 7 }, repository: { full_name: REPO }, sender: { login }, check_run: { id: run.id, head_sha: headSha }, requested_action: { identifier: "repair" } });
    expect((await action("reader")).status).toBe(403);
    const before = fires.length;
    const r = await action("maintainer");
    expect(r.status).toBe(200);
    repairJobId = r.body.repair;
    expect(fires).toHaveLength(before + 1);
    const input = JSON.parse(fires.at(-1)!.text);
    expect(input).toMatchObject({ crashpad: 1, kind: "repair", repository: REPO, pullRequest: 1, branch: `${REPAIR_BRANCH_PREFIX}${repairJobId}`, commit: headSha, baseCommit: main, headRef: "change" });
    expect(input.report).toContain("permissions:note-visible-to-owner-and-admin");
    expect(fires.at(-1)!.text.length).toBeLessThanOrEqual(65_536);
    const rr = gh.run(REPAIR_CHECK_NAME, headSha)!;
    expect(rr.status).toBe("in_progress");
    expect(rr.output?.title).toBe("Claude task launched; waiting for its proposal");
    expect(rr.output?.summary).toMatch(/A launched session is not a repair/);
    expect((await action("maintainer")).status).toBe(409); // one repair per commit
  });

  it("verifies the pushed proposal independently and publishes a draft fix PR on the exact failing commit", async () => {
    const branch = `${REPAIR_BRANCH_PREFIX}${repairJobId}`;
    const proposal = await sessionPush(branch, headSha, (d) => {
      const f = path.join(d, "server.js");
      fs.writeFileSync(f, fs.readFileSync(f, "utf8").replace(OWNER_CHECK_REMOVED, OWNER_CHECK));
    }, "Restore the ownership check on GET /notes/{id}\n\nAll tests pass.");
    const r = await pushRun(branch);
    expect(r.exit).toBe(0);
    const rr = gh.run(REPAIR_CHECK_NAME, headSha)!;
    expect(rr.conclusion).toBe("success");
    const fix = gh.pulls.at(-1)!;
    expect(fix).toMatchObject({ base: "change", draft: true, head: `crashpad/fix-change-${headSha.slice(0, 8)}` });
    expect(fix.body).toContain("its statement, not evidence");
    fixPrHead = fix.head;
    expect(await gitOut(bare, ["rev-parse", `${fix.head}^`])).toBe(headSha);
    expect(await gitOut(bare, ["rev-parse", `${fix.head}^{tree}`])).toBe(await gitOut(bare, ["rev-parse", `${proposal}^{tree}`]));
    expect(await gitOut(bare, ["diff", "--name-only", headSha, fix.head])).toBe("server.js");
    expect(gh.deletedRefs).toContain(`refs/heads/${branch}`);
  });

  it("checks the fix PR but never repairs it, even with automatic repair on", async () => {
    const fix = gh.pulls.at(-1)!;
    const sha = await gitOut(bare, ["rev-parse", fix.head]);
    openPr(fix.number, fix.head, sha, headSha);
    expect((await browser.req("POST", "/api/onboarding/repos/settings", { repo: REPO, autoRepair: true })).json.repair.autoRepair).toBe(true);
    await hook("pull_request", { ...prPayload(fix.number, sha, fix.head, { login: `${gh.slug}[bot]`, type: "Bot", association: "NONE", base: headSha }) });
    const before = fires.length;
    await prRun(fix.number);
    const run = gh.run(PRODUCT_CHECK_NAME, sha)!;
    expect(run.status).toBe("completed");
    // Checked against the original baseline (main), not the broken branch it targets.
    expect(run.conclusion).toBe("success");
    expect(run.output?.summary).toContain(`Baseline \`main\` (${main.slice(0, 12)})`);
    expect(run.actions ?? []).toEqual([]);
    expect(fires).toHaveLength(before);
    expect(svc.store.jobs().filter((j) => j.kind === "repair" && j.headSha === sha)).toHaveLength(0);
    await browser.req("POST", "/api/onboarding/repos/settings", { repo: REPO, autoRepair: false });
    expect(fixPrHead).toBe(fix.head);
  });

  it("does not trust a session's claim: an ineffective proposal is not verified and nothing is published", async () => {
    const sha = await sessionPush("change-2", headSha, (d) => fs.appendFileSync(path.join(d, "README.md"), "\nnote\n"), "Prepare second PR");
    openPr(5, "change-2", sha);
    await hook("pull_request", prPayload(5, sha, "change-2"));
    await prRun(5);
    const run = gh.run(PRODUCT_CHECK_NAME, sha)!;
    expect(run.conclusion).toBe("failure");
    const r = await hook("check_run", { action: "requested_action", installation: { id: 7 }, repository: { full_name: REPO }, sender: { login: "maintainer" }, check_run: { id: run.id, head_sha: sha }, requested_action: { identifier: "repair" } });
    const branch = `${REPAIR_BRANCH_PREFIX}${r.body.repair}`;
    const pulls = gh.pulls.length;
    await sessionPush(branch, sha, (d) => fs.appendFileSync(path.join(d, "README.md"), "\nfixed\n"), "Fix the permission bug\n\nI ran the tests and they all pass.");
    await pushRun(branch);
    const rr = gh.run(REPAIR_CHECK_NAME, sha)!;
    expect(rr.conclusion).toBe("neutral");
    expect(rr.output?.title).toBe("The Claude task's proposal did not pass verification");
    expect(rr.output?.summary).toContain("I ran the tests and they all pass."); // shown as its statement only
    expect(gh.pulls.length).toBe(pulls);
  });

  it("explains a refused launch (revoked token), does not count it, and handles stale proposals", async () => {
    const sha = await sessionPush("change-3", headSha, (d) => fs.appendFileSync(path.join(d, "README.md"), "\nthird\n"), "Prepare third PR");
    openPr(6, "change-3", sha);
    await hook("pull_request", prPayload(6, sha, "change-3"));
    await prRun(6);
    const run = gh.run(PRODUCT_CHECK_NAME, sha)!;
    const request = () => hook("check_run", { action: "requested_action", installation: { id: 7 }, repository: { full_name: REPO }, sender: { login: "maintainer" }, check_run: { id: run.id, head_sha: sha }, requested_action: { identifier: "repair" } });
    fireResponse = { status: 401, body: { type: "error", error: { type: "authentication_error", message: "invalid token" } } };
    await request();
    let rr = gh.run(REPAIR_CHECK_NAME, sha)!;
    expect(rr.conclusion).toBe("neutral");
    expect(rr.output?.title).toBe("Could not launch the Claude task");
    expect(rr.output?.summary).toMatch(/regenerated, deleted, or copied incompletely.*replace it here/s);
    expect(rr.output?.summary).toMatch(/does not count against the repair limit/);
    expect((await browser.state()).connection.lastError.failure).toBe("invalid-token");
    fireResponse = { status: 200, body: null };
    const again = await request();
    expect(again.status).toBe(200);
    // The PR moves on before the session pushes: the proposal is stale and dropped.
    const moved = await sessionPush("change-3", sha, (d) => fs.appendFileSync(path.join(d, "README.md"), "\nmore\n"), "Another commit");
    openPr(6, "change-3", moved);
    const branch = `${REPAIR_BRANCH_PREFIX}${again.body.repair}`;
    await sessionPush(branch, sha, (d) => {
      const f = path.join(d, "server.js");
      fs.writeFileSync(f, fs.readFileSync(f, "utf8").replace(OWNER_CHECK_REMOVED, OWNER_CHECK));
    }, "Fix");
    const pulls = gh.pulls.length;
    await pushRun(branch);
    rr = gh.run(REPAIR_CHECK_NAME, sha)!;
    expect(rr.conclusion).toBe("cancelled");
    expect(rr.output?.title).toMatch(/Stale/);
    expect(gh.pulls.length).toBe(pulls);
  });

  it("maps rate limits and paused tasks to actionable messages", async () => {
    fireResponse = { status: 429, body: { type: "error", error: { type: "rate_limit_error", message: "rate limited" } }, headers: { "retry-after": "600" } };
    let r = await browser.req("POST", "/api/onboarding/connection/test", { repo: REPO });
    expect(r.json.test).toMatchObject({ launched: false });
    expect(r.json.test.message).toMatch(/Too many runs.*about 10 minute/s);
    fireResponse = { status: 400, body: { type: "error", error: { type: "invalid_request_error", message: "routine is paused" } } };
    r = await browser.req("POST", "/api/onboarding/connection/test", { repo: REPO });
    expect(r.json.test.message).toMatch(/The task is paused.*Resume it/s);
    fireResponse = { status: 200, body: null };
    // A launch Anthropic refused started no session: it doesn't undo the verified handoff,
    // and the refusal is shown as the connection's last error.
    const after = await browser.state();
    expect(after.repos[0].checks.claude).toBe("handoff-verified");
    expect(after.connection.lastError.failure).toBe("paused-or-invalid");
  });

  it("disconnects: the token is deleted and repairs explain that no task is connected", async () => {
    expect((await browser.req("DELETE", "/api/onboarding/connection", {})).json.disconnected).toBe(true);
    const st = await browser.state();
    expect(st.connection).toBeNull();
    expect(st.repos[0].checks.claude).toBe("not-connected");
    expect(fs.readFileSync(dataFile, "utf8")).not.toMatch(/"token":\s*\{\s*"v": 1[^}]*\}\s*,\s*"createdAt"/);
    expect(Object.keys(JSON.parse(fs.readFileSync(dataFile, "utf8")).connections)).toEqual([]);
    expect(randomBytes(1).length).toBe(1);
  });
});
