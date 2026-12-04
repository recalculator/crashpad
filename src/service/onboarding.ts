import { randomBytes } from "node:crypto";
import type http from "node:http";
import { discoverNode } from "../discovery/node.ts";
import { GitHubHttpError } from "../github/client.ts";
import { GitHubTreeSource } from "./github-tree-source.ts";
import { parseTriggerUrl, RoutineInputError, ROUTINES_PAGE, TASK_INSTRUCTION, validateToken } from "../cloud/routine.ts";
import type { SecretBox } from "../cloud/secrets.ts";
import { WORKFLOW_PATH } from "../cloud/workflow.ts";
import { asUser } from "./github-app.ts";
import { CloudHttpError } from "./cloud.ts";
import { verifiedHandoff, type Connection, type Session, type User } from "./store.ts";
import { HttpError, readBody, type CrashpadService, type RouteResult } from "./server.ts";
import { WIZARD_CSS, WIZARD_HTML, WIZARD_JS } from "./wizard-page.ts";
import { APPLE_TOUCH_PNG, FAVICON_SVG, ICON_64_PNG } from "./brand.ts";
import { SUPPORT_HTML } from "./support-page.ts";
import { normalizeDocPaths } from "../cloud/relevance.ts";

/**
 * The browser setup wizard: sign in with GitHub, install the App, see what Crashpad
 * detects in each selected repository, connect a Claude cloud task, set up cloud checks
 * (a setup pull request), and see a readiness result that is "Ready" only when every
 * piece has been verified. All progress lives on the server (keyed by the GitHub user),
 * so leaving for GitHub or Claude and coming back resumes where the user was.
 *
 * Credentials: the browser holds only an opaque HttpOnly session cookie. A GitHub user
 * token and a Claude task token are kept server-side, encrypted, and never sent back.
 */

const COOKIE = "crashpad_session";

export interface Inspection {
  at: string;
  sha: string;
  supported: boolean;
  blockers: string[];
  facts: string[];
  missing: Array<{ area: string; message: string }>;
  /** "not-inspected": a relevant file exists but couldn't be read, so the area is unknown. */
  areas: Record<string, "detected" | "missing" | "not-inspected">;
  postgres: boolean;
  /** False when any file discovery asked for couldn't be inspected (listed in `skipped`). */
  complete: boolean;
  /** Files that exist (or may exist) but couldn't be inspected, with the reason. Distinct from `missing`. */
  skipped: Array<{ path: string; reason: string }>;
}

/** Which coverage areas a file discovery reads informs. */
export function areasForPath(p: string): string[] {
  const f = p.replace(/\/$/, "");
  if (f === "crashpad.http.json") return ["permissions", "workflows"];
  if (/^(openapi|swagger)\.|^(openapi|api|docs|spec)\/openapi\./.test(f)) return ["api"];
  if (/^(prisma|drizzle|db|sql|database|migrations)(\/|$)|^drizzle\.config\.|^(schema|seed)\.sql$|^crashpad\.checks\.json$/.test(f)) return ["database"];
  if (f === "(repository root)") return ["database", "api", "config", "permissions", "workflows"];
  return ["config"];
}

function cookies(req: http.IncomingMessage): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of String(req.headers.cookie ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

export class Onboarding {
  private svc: CrashpadService;
  private box: SecretBox;
  private inspections = new Map<string, Inspection>();
  /** The last failed inspection per repository, shown on the setup page until one succeeds. */
  private inspectErrors = new Map<string, { at: string; message: string }>();
  private cache = new Map<string, { at: number; value: unknown }>();

  constructor(svc: CrashpadService, box: SecretBox) {
    this.svc = svc;
    this.box = box;
  }

  private get store() {
    return this.svc.store;
  }
  private get cfg() {
    return this.svc.cfg;
  }
  private get secureCookies(): boolean {
    return !!this.cfg.publicUrl?.startsWith("https://");
  }

  private async cached<T>(key: string, ms: number, f: () => Promise<T>): Promise<T> {
    const hit = this.cache.get(key);
    if (hit && Date.now() - hit.at < ms) return hit.value as T;
    const value = await f();
    this.cache.set(key, { at: Date.now(), value });
    return value;
  }

  // ---------------------------------------------------------------- sessions

  private session(req: http.IncomingMessage): { id: string; s: Session; created: boolean } {
    const id = cookies(req)[COOKIE];
    const s = id ? this.store.session(id) : null;
    if (id && s) return { id, s, created: false };
    const n = this.store.createSession();
    return { id: n.id, s: n.session, created: true };
  }

  private cookieHeader(id: string): string {
    return `${COOKIE}=${encodeURIComponent(id)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${14 * 86400}${this.secureCookies ? "; Secure" : ""}`;
  }

  private user(s: Session): User | null {
    return s.userId === null ? null : this.store.user(s.userId);
  }

  private userToken(u: User): string | null {
    if (!u.token || (u.tokenExpiresAt && Date.parse(u.tokenExpiresAt) < Date.now() + 60_000)) return null;
    return this.box.open(u.token, `user:${u.id}`);
  }

  /** After GitHub sign-in: remember who this is and which installations of the App they can access. */
  /** Returns the NEW session id: the pre-sign-in session is replaced, so a planted session cannot become signed in. */
  private async finishSignIn(sid: string, token: string, expiresIn?: number): Promise<string> {
    let gu: { id: number; login: string };
    try {
      gu = await asUser<{ id: number; login: string }>(this.cfg.apiUrl, token, "GET", "/user");
    } catch (err) {
      throw new HttpError(401, `GitHub did not accept the sign-in: ${(err as Error).message}`);
    }
    const prev = this.store.user(gu.id);
    const u: User = {
      id: gu.id,
      login: gu.login,
      token: this.box.seal(token, `user:${gu.id}`),
      tokenExpiresAt: expiresIn ? new Date(Date.now() + expiresIn * 1000).toISOString() : null,
      installations: prev?.installations ?? [],
      wizard: prev?.wizard ?? {},
      updatedAt: new Date().toISOString(),
    };
    this.store.putUser(u);
    this.store.deleteSession(sid);
    const fresh = this.store.createSession();
    this.store.updateSession(fresh.id, { userId: gu.id });
    await this.refreshInstallations(u).catch((e) => this.svc.logLine(`installations for ${u.login}: ${(e as Error).message}`));
    return fresh.id;
  }

  /**
   * Installations of this App the user can access, and each one's repositories, reconciled
   * with GitHub, so a missed installation or installation_repositories webhook never leaves
   * the page stale. Without a fresh user token, the installations already known for the
   * user are still reconciled through the App.
   */
  private async refreshInstallations(u: User): Promise<void> {
    const token = this.userToken(u);
    let ids = u.installations;
    if (token) {
      const mine: Array<{ id: number; app_id?: number }> = [];
      for (let page = 1; page <= 10; page++) {
        const r = await asUser<{ total_count?: number; installations: Array<{ id: number; app_id?: number }> }>(this.cfg.apiUrl, token, "GET", `/user/installations?per_page=100&page=${page}`);
        mine.push(...r.installations.filter((i) => !i.app_id || String(i.app_id) === this.cfg.appId));
        if (r.installations.length < 100) break;
      }
      ids = mine.map((i) => i.id);
      // Installations the user can no longer access drop out of their view.
      this.store.putUser({ ...u, installations: ids });
    }
    for (const id of ids) await this.svc.reconcileInstallation(id, { force: !this.store.installation(id) });
  }

  // ---------------------------------------------------------------- what the user can see

  private reposFor(u: User): Array<{ repo: string; installationId: number; account: string }> {
    const out: Array<{ repo: string; installationId: number; account: string }> = [];
    for (const id of u.installations) {
      const i = this.store.installation(id);
      if (!i || i.suspended) continue;
      for (const r of i.repositories) out.push({ repo: r, installationId: id, account: i.account });
    }
    return out;
  }

  private async requireRepo(u: User, repo: string): Promise<{ repo: string; installationId: number }> {
    const r = this.reposFor(u).find((x) => x.repo === repo.toLowerCase());
    if (!r) throw new HttpError(403, `${repo} is not in an installation of the Crashpad App that you can access`);
    if (!(await this.svc.hasWriteAccess(r.installationId, r.repo, u.login))) throw new HttpError(403, `${u.login} does not have write access to ${repo}`);
    return r;
  }

  private myConnection(u: User): Connection | null {
    return this.store.connections().find((c) => c.ownerId === u.id) ?? null;
  }

  private publicConnection(c: Connection | null) {
    if (!c) return null;
    // Never the token, and not even part of it.
    const verified: Record<string, { at: string }> = {};
    for (const r of [...Object.keys(c.verified ?? {}), ...(c.test ? [c.test.repo] : [])]) {
      const v = verifiedHandoff(c, r);
      if (v) verified[r.toLowerCase()] = { at: v.at };
    }
    // "running" only while Crashpad is still waiting for the test branch (it stops after 30 minutes or a wrong push).
    const running = !!c.test && c.test.launched && !c.test.handoffVerifiedAt && Date.now() - Date.parse(c.test.at) < 30 * 60_000 && !/not as instructed|No test branch arrived/.test(c.test.message);
    return { id: c.id, triggerId: c.triggerId, createdAt: c.createdAt, updatedAt: c.updatedAt, test: c.test ? { ...c.test, running } : null, lastError: c.lastError ?? null, verified };
  }

  private async installationPermissions(installationId: number): Promise<Record<string, string>> {
    // Cached only once it includes what the cloud path needs, so a permission accepted on
    // GitHub shows up as soon as the user returns to the page.
    const hit = this.cache.get(`perm:${installationId}`)?.value as Record<string, string> | undefined;
    if (hit?.workflows === "write") return hit;
    return this.cached(`perm:${installationId}`, 0, async () => (await this.svc.app.asApp<{ permissions: Record<string, string> }>("GET", `/app/installations/${installationId}`)).permissions ?? {});
  }

  private async workflowOnDefault(installationId: number, repo: string): Promise<boolean> {
    // Only a positive answer is cached: a merge of the setup PR shows up on the next look.
    if (this.cache.get(`wf:${repo}`)?.value === true) return true;
    return this.cached(`wf:${repo}`, 0, async () => {
      const f = await this.svc.app.asInstallation<{ sha: string }>(installationId, "GET", `/repos/${repo}/contents/${WORKFLOW_PATH}`).catch((e) => (e instanceof GitHubHttpError && e.status === 404 ? null : Promise.reject(e)));
      return !!f;
    });
  }

  private async setupPrState(installationId: number, repo: string, n: number): Promise<{ state: string; merged: boolean }> {
    return this.cached(`pr:${repo}#${n}`, 20_000, async () => {
      const pr = await this.svc.app.asInstallation<{ state: string; merged_at: string | null }>(installationId, "GET", `/repos/${repo}/pulls/${n}`);
      return { state: pr.state, merged: !!pr.merged_at };
    });
  }

  /** Each repository's readiness. Installation, cloud execution and the Claude handoff are separate, and each must be verified. */
  private async repoState(u: User, r: { repo: string; installationId: number; account: string }, conn: Connection | null) {
    const pol = this.store.policy(r.repo);
    const cloud = pol?.cloud;
    const inspection = this.inspections.get(r.repo) ?? null;
    const errors: string[] = [];
    let workflow: "missing" | "setup-pr-open" | "on-default-branch" = "missing";
    let setupPr: { number: number; url: string; state: string } | null = null;
    let workflowsPermission: string | null = null;
    try {
      // "none" when GitHub says the App lacks it; null only when the permissions couldn't be read.
      workflowsPermission = (await this.installationPermissions(r.installationId)).workflows ?? "none";
    } catch (e) {
      errors.push(`could not read the installation's permissions: ${(e as Error).message}`);
    }
    try {
      if (await this.workflowOnDefault(r.installationId, r.repo)) workflow = "on-default-branch";
      else if (cloud?.setupPr) {
        const st = await this.setupPrState(r.installationId, r.repo, cloud.setupPr.number);
        setupPr = { number: cloud.setupPr.number, url: cloud.setupPr.url, state: st.merged ? "merged" : st.state };
        if (st.state === "open") workflow = "setup-pr-open";
      }
    } catch (e) {
      errors.push(`could not read the workflow state: ${(e as Error).message}`);
    }
    if (!setupPr && cloud?.setupPr) setupPr = { number: cloud.setupPr.number, url: cloud.setupPr.url, state: "unknown" };
    // Before setup the repository has no connection yet; it will use the signed-in user's.
    const claudeFor = cloud?.connectionId ? (conn && cloud.connectionId === conn.id ? conn : this.store.connection(cloud.connectionId)) : conn;
    // A handoff test proves the task can push to the repository it tested, and no other:
    // the task may not include every repository.
    const tested = claudeFor?.test?.repo === r.repo ? claudeFor.test : undefined;
    const running = !!tested && tested.launched && !tested.handoffVerifiedAt && Date.now() - Date.parse(tested.at) < 30 * 60_000 && !/not as instructed|No test branch arrived/.test(tested.message);
    const claude = !claudeFor ? "not-connected" : verifiedHandoff(claudeFor, r.repo) ? "handoff-verified" : running ? "launched" : "connected-untested";
    const checks = {
      installed: true,
      inspected: inspection ? (inspection.supported ? "supported" : "unsupported") : "not-inspected",
      cloudEnabled: !!cloud?.enabled,
      workflow,
      execution: cloud?.firstReport ? "verified" : "not-verified",
      claude,
    };
    // Ready means ready for checks. Repairs with Claude are optional and reported separately.
    const ready = checks.cloudEnabled && checks.inspected !== "unsupported" && workflow === "on-default-branch" && checks.execution === "verified";
    const repairReady = ready && claude === "handoff-verified";
    let next: string;
    if (inspection && !inspection.supported) next = `Not supported yet: ${inspection.blockers[0] ?? "see blockers"}.`;
    else if (cloud?.enabled && cloud.manualWorkflow && workflow === "missing") next = "Add the workflow file on GitHub exactly as generated (step 4); this page updates once it's on the default branch or in a pull request.";
    else if (!cloud?.enabled || workflow === "missing") next = workflowsPermission !== "write" ? "Set up cloud checks: add the workflow file yourself (step 4). The App can't open a setup pull request without the Workflows permission, and doesn't need it for this." : "Set up cloud checks: open a setup pull request, or add the workflow file yourself (step 4).";
    else if (workflow === "setup-pr-open" && checks.execution !== "verified") next = `Wait for the setup pull request's Crashpad check to finish, then merge #${setupPr?.number}.`;
    else if (workflow === "setup-pr-open") next = `Cloud checks run. Review and merge the setup pull request #${setupPr?.number}.`;
    else if (checks.execution !== "verified") next = "Open or update a pull request: the first Crashpad workflow run verifies cloud execution.";
    else if (!conn) next = "Ready for checks. Optional: connect a Claude cloud task to offer “Repair with Claude” on failing checks (steps 5 to 7).";
    else if (claude !== "handoff-verified") next = claude === "launched" ? "Ready for checks. Waiting for the Claude test session to push its branch; this page updates by itself." : "Ready for checks. Optional: test the Claude connection for this repository (step 7) to enable repairs.";
    else next = "Ready for checks and repairs. Failing Crashpad checks show a “Repair with Claude” button.";
    return {
      repo: r.repo,
      account: r.account,
      installationId: r.installationId,
      selected: (u.wizard.selected ?? []).includes(r.repo),
      inspection,
      inspectError: inspection ? null : (this.inspectErrors.get(r.repo) ?? null),
      checks,
      ready,
      repairReady,
      next,
      setupPr,
      workflowsPermission,
      policy: this.svc.repoPolicy(r.repo),
      docsOnlyPaths: cloud?.docsSkip?.paths ?? [],
      firstReport: cloud?.firstReport ?? null,
      errors,
    };
  }

  async state(s: Session) {
    const u = this.user(s);
    const app = { slug: this.cfg.appSlug ?? null, installUrl: this.cfg.appSlug ? `${this.cfg.webUrl.replace(/\/$/, "")}/apps/${this.cfg.appSlug}/installations/new` : null };
    const base = { csrf: s.csrf, signInMethod: this.cfg.clientSecret ? "redirect" : "device", app, routinesPage: ROUTINES_PAGE, taskInstruction: TASK_INSTRUCTION, serviceReady: { publicUrl: !!this.cfg.publicUrl, commit: !!this.svc.cloud.o.crashpadCommit } };
    if (!u) return { ...base, signedIn: false, device: s.device ? { userCode: s.device.userCode, verificationUri: s.device.verificationUri } : null };
    let syncError: string | null = null;
    await this.cached(`inst:${u.id}`, Math.min(15_000, this.cfg.reconcileIntervalMs ?? 15_000), () => this.refreshInstallations(u)).catch((e) => (syncError = `could not list your installations on GitHub: ${(e as Error).message}`));
    const fresh = this.store.user(u.id)!;
    let conn = this.myConnection(fresh);
    if (conn?.test?.launched && !conn.test.handoffVerifiedAt) {
      await this.svc.cloud.pollHandoff(conn).catch(() => {});
      conn = this.store.connection(conn.id);
    }
    const repos = await Promise.all(this.reposFor(fresh).map((r) => this.repoState(fresh, r, conn)));
    const syncErrors = [...(syncError ? [syncError] : []), ...fresh.installations.map((id) => this.svc.reconcileError(id)).filter((e): e is string => !!e)];
    return { ...base, signedIn: true, syncErrors, user: { login: fresh.login }, tokenFresh: !!this.userToken(fresh), choice: fresh.wizard.choice ?? null, installations: fresh.installations.length, repos, connection: this.publicConnection(conn) };
  }

  // ---------------------------------------------------------------- inspection

  /**
   * Run Crashpad's discovery on the default branch's files, read selectively through
   * GitHub's API (see GitHubTreeSource): only the metadata, configuration and source files
   * discovery asks for, all at one resolved commit, within explicit limits. Large
   * unrelated files are never downloaded. Nothing read is executed.
   */
  async inspect(installationId: number, repo: string): Promise<Inspection> {
    try {
      const result = await this.inspectOnce(installationId, repo);
      this.inspectErrors.delete(repo);
      return result;
    } catch (err) {
      const e = err as Error;
      const message = err instanceof GitHubHttpError ? `GitHub couldn't resolve ${repo}'s default branch: ${e.message}` : e.message;
      this.inspectErrors.set(repo, { at: new Date().toISOString(), message });
      if (err instanceof HttpError) throw err;
      throw new HttpError(err instanceof GitHubHttpError && (err.status === 403 || err.status === 429) ? 503 : 502, message);
    }
  }

  private async inspectOnce(installationId: number, repo: string): Promise<Inspection> {
    const info = await this.svc.app.asInstallation<{ default_branch: string }>(installationId, "GET", `/repos/${repo}`);
    const ref = await this.svc.app.asInstallation<{ object: { sha: string } }>(installationId, "GET", `/repos/${repo}/git/ref/heads/${encodeURIComponent(info.default_branch)}`);
    const sha = ref.object.sha;
    const hit = this.inspections.get(repo);
    if (hit?.sha === sha) return hit;
    // A token for this one repository with read-only contents: the installation's scope, narrowed.
    const tok = await this.svc.app.installationToken(installationId, { repositories: [repo.split("/")[1]!], permissions: { contents: "read", metadata: "read" } });
    const src = new GitHubTreeSource({ apiUrl: this.cfg.apiUrl, token: tok.token, repo, commit: sha, ...(this.cfg.inspectLimits ? { limits: this.cfg.inspectLimits } : {}) });
    await src.load();
    const base = { at: new Date().toISOString(), sha, facts: [] as string[], missing: [] as Inspection["missing"], areas: {} as Inspection["areas"], postgres: false };
    let result: Inspection;
    if (!(await src.exists("package.json"))) {
      const skipped = src.skipped.find((x) => x.path === "package.json");
      const blocker = skipped ? `package.json couldn't be inspected: ${skipped.reason}` : "no package.json at the repository root: Crashpad currently supports Node.js/TypeScript projects only";
      result = { ...base, supported: false, complete: !src.skipped.length, blockers: [blocker], skipped: src.skipped.map(({ path, reason }) => ({ path, reason })) };
    } else {
      const d = await discoverNode(src, ".");
      const layer = d.layer as Record<string, unknown>;
      // Permissions and workflows are runtime scenarios (crashpad.http.json): business rules
      // Crashpad cannot invent, so without that file those areas are reported as not configured.
      const areas: Inspection["areas"] = {
        database: layer.database || layer.orm ? "detected" : "missing",
        api: layer.api ? "detected" : "missing",
        config: layer.app ? "detected" : "missing",
        permissions: layer.http ? "detected" : "missing",
        workflows: layer.http ? "detected" : "missing",
      };
      // A file that couldn't be read leaves its area unknown: never detected, never fully covered.
      for (const x of src.skipped) for (const a of areasForPath(x.path)) areas[a] = "not-inspected";
      const blockers = d.missing.filter((m) => m.area === "config" && /start|package\.json/i.test(m.message)).map((m) => m.message);
      const pkgSkip = src.skipped.find((x) => x.path === "package.json");
      if (pkgSkip) blockers.unshift(`package.json couldn't be inspected: ${pkgSkip.reason}`);
      result = { ...base, supported: !pkgSkip, complete: !src.skipped.length, blockers, facts: d.facts.slice(0, 40), missing: d.missing.slice(0, 40).map((m) => ({ area: m.area, message: m.message })), areas, postgres: !!(layer.database || layer.orm), skipped: src.skipped.map(({ path, reason }) => ({ path, reason })) };
    }
    this.svc.logLine(`inspected ${repo}@${sha.slice(0, 12)}: ${src.requests} GitHub request(s), ${src.bytes} byte(s) read${src.truncated ? ", tree listed per directory" : ""}${src.skipped.length ? `, ${src.skipped.length} file(s) not inspected` : ""}`);
    // Don't keep a result that a later attempt could complete (request or time budget).
    if (!src.skipped.some((x) => x.transient)) this.inspections.set(repo, result);
    return result;
  }

  // ---------------------------------------------------------------- GitHub sign-in

  private async exchangeCode(code: string): Promise<{ token: string; expiresIn?: number }> {
    const r = await (this.cfg.fetchImpl ?? fetch)(`${this.cfg.webUrl.replace(/\/$/, "")}/login/oauth/access_token`, {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/json" },
      body: JSON.stringify({ client_id: this.cfg.clientId, client_secret: this.cfg.clientSecret, code, redirect_uri: `${this.cfg.publicUrl}/auth/github/callback` }),
      signal: AbortSignal.timeout(30_000),
    });
    const j = (await r.json().catch(() => ({}))) as { access_token?: string; expires_in?: number; error_description?: string; error?: string };
    if (!j.access_token) throw new HttpError(401, `GitHub sign-in failed: ${j.error_description ?? j.error ?? r.status}`);
    return { token: j.access_token, ...(j.expires_in ? { expiresIn: j.expires_in } : {}) };
  }

  private async devicePost(p: string, body: Record<string, string>): Promise<Record<string, any>> {
    const r = await (this.cfg.fetchImpl ?? fetch)(`${this.cfg.webUrl.replace(/\/$/, "")}${p}`, { method: "POST", headers: { accept: "application/json", "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(30_000) });
    return (await r.json().catch(() => ({}))) as Record<string, any>;
  }

  // ---------------------------------------------------------------- HTTP

  async route(req: http.IncomingMessage, url: URL): Promise<RouteResult> {
    const p = url.pathname;
    // Static assets: no session is created for them.
    if (req.method === "GET" && p === "/favicon.svg") return { status: 200, raw: FAVICON_SVG, headers: { "content-type": "image/svg+xml" } };
    if (req.method === "GET" && p === "/favicon.ico") return { status: 200, raw: ICON_64_PNG, headers: { "content-type": "image/png" } };
    if (req.method === "GET" && p === "/setup/apple-touch-icon.png") return { status: 200, raw: APPLE_TOUCH_PNG, headers: { "content-type": "image/png" } };
    if (req.method === "GET" && p === "/setup/app.js") return { status: 200, raw: WIZARD_JS, headers: { "content-type": "text/javascript; charset=utf-8" } };
    if (req.method === "GET" && p === "/setup/app.css") return { status: 200, raw: WIZARD_CSS, headers: { "content-type": "text/css; charset=utf-8" } };
    if (req.method === "GET" && p === "/support") return { status: 200, html: SUPPORT_HTML };
    const { id: sid, s, created } = this.session(req);
    const setCookie: Record<string, string> = created ? { "set-cookie": this.cookieHeader(sid) } : {};
    const redirect = (to: string): RouteResult => ({ status: 302, raw: "", headers: { location: to, ...setCookie } });

    if (req.method === "GET" && (p === "/" || p === "/setup")) return p === "/" ? redirect("/setup") : { status: 200, html: WIZARD_HTML, headers: setCookie };

    if (req.method === "GET" && p === "/auth/github/start") {
      if (!this.cfg.clientSecret || !this.cfg.clientId || !this.cfg.publicUrl) return redirect("/setup?signin=device");
      const state = randomBytes(16).toString("hex");
      this.store.updateSession(sid, { oauthState: state });
      const q = new URLSearchParams({ client_id: this.cfg.clientId, redirect_uri: `${this.cfg.publicUrl}/auth/github/callback`, state });
      return redirect(`${this.cfg.webUrl.replace(/\/$/, "")}/login/oauth/authorize?${q}`);
    }
    if (req.method === "GET" && p === "/auth/github/callback") {
      const code = url.searchParams.get("code");
      if (!code || !s.oauthState || url.searchParams.get("state") !== s.oauthState) return redirect("/setup?error=signin-state");
      const t = await this.exchangeCode(code);
      const next = await this.finishSignIn(sid, t.token, t.expiresIn);
      return { status: 302, raw: "", headers: { location: "/setup", "set-cookie": this.cookieHeader(next) } };
    }

    if (!p.startsWith("/api/onboarding/")) return { status: 404, body: { error: "not found" } };
    const json = (status: number, body: unknown): RouteResult => ({ status, body, headers: setCookie });
    if (req.method === "GET" && p === "/api/onboarding/state") return json(200, await this.state(s));

    // Everything below changes state: same-origin requests carrying the session's CSRF token only.
    if (req.headers["x-crashpad-csrf"] !== s.csrf) return json(403, { error: "missing or wrong CSRF token; reload the page" });
    const origin = req.headers.origin;
    if (origin && this.cfg.publicUrl && origin !== this.cfg.publicUrl) return json(403, { error: "cross-origin request refused" });
    const body = (JSON.parse((await readBody(req, 64 * 1024)).toString("utf8") || "{}") ?? {}) as Record<string, unknown>;

    if (req.method === "POST" && p === "/api/onboarding/device/start") {
      if (!this.cfg.clientId) return json(503, { error: "the service has no GitHub App client ID configured" });
      const c = await this.devicePost("/login/device/code", { client_id: this.cfg.clientId });
      if (!c.device_code) return json(502, { error: `GitHub did not start the sign-in: ${c.error_description ?? c.error ?? "unknown"} (is "Enable Device Flow" on for the App?)` });
      this.store.updateSession(sid, { device: { deviceCode: this.box.seal(c.device_code, `device:${sid.slice(0, 16)}`), userCode: c.user_code, verificationUri: c.verification_uri, interval: Number(c.interval ?? 5), expiresAt: Date.now() + Number(c.expires_in ?? 900) * 1000 } });
      return json(200, { userCode: c.user_code, verificationUri: c.verification_uri, interval: Number(c.interval ?? 5) });
    }
    if (req.method === "POST" && p === "/api/onboarding/device/poll") {
      const d = s.device;
      if (!d || d.expiresAt < Date.now()) return json(410, { error: "the sign-in code expired; start again" });
      const code = this.box.open(d.deviceCode, `device:${sid.slice(0, 16)}`);
      if (!code) return json(410, { error: "start the sign-in again" });
      const t = await this.devicePost("/login/oauth/access_token", { client_id: this.cfg.clientId!, device_code: code, grant_type: "urn:ietf:params:oauth:grant-type:device_code" });
      if (t.access_token) {
        const next = await this.finishSignIn(sid, t.access_token, t.expires_in);
        return { status: 200, body: { status: "signed-in" }, headers: { "set-cookie": this.cookieHeader(next) } };
      }
      if (t.error === "authorization_pending" || t.error === "slow_down") return json(200, { status: "pending", interval: d.interval + (t.error === "slow_down" ? 5 : 0) });
      return json(400, { error: `GitHub sign-in failed: ${t.error_description ?? t.error}` });
    }
    if (req.method === "POST" && p === "/api/onboarding/signout") {
      this.store.deleteSession(sid);
      return { status: 200, body: { ok: true }, headers: { "set-cookie": `${COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax${this.secureCookies ? "; Secure" : ""}` } };
    }

    const u = this.user(s);
    if (!u) return json(401, { error: "sign in with GitHub first" });
    try {
      if (req.method === "POST" && p === "/api/onboarding/select") {
        const all = new Set(this.reposFor(u).map((r) => r.repo));
        const selected = (Array.isArray(body.repos) ? body.repos : []).map((x) => String(x).toLowerCase()).filter((x) => all.has(x));
        this.store.putUser({ ...u, wizard: { ...u.wizard, selected } });
        return json(200, { selected });
      }
      if (req.method === "POST" && p === "/api/onboarding/inspect") {
        const r = await this.requireRepo(u, String(body.repo ?? ""));
        return json(200, await this.inspect(r.installationId, r.repo));
      }
      if (req.method === "POST" && p === "/api/onboarding/choice") {
        if (body.choice !== "subscription") return json(400, { error: "the only cloud option is your Claude subscription" });
        this.store.putUser({ ...u, wizard: { ...u.wizard, choice: "subscription" } });
        return json(200, { choice: "subscription" });
      }
      if (req.method === "POST" && p === "/api/onboarding/connection") {
        let triggerId: string;
        let token: string;
        try {
          triggerId = parseTriggerUrl(String(body.triggerUrl ?? ""));
          token = validateToken(String(body.token ?? ""));
        } catch (err) {
          if (err instanceof RoutineInputError) return json(400, { error: err.message });
          throw err;
        }
        const prev = this.myConnection(u);
        const id = prev?.id ?? randomBytes(8).toString("hex");
        const conn: Connection = { id, ownerId: u.id, ownerLogin: u.login, triggerId, token: this.box.seal(token, `connection:${id}`), createdAt: prev?.createdAt ?? new Date().toISOString(), updatedAt: new Date().toISOString() };
        this.store.putConnection(conn);
        // Repositories this user set up for the cloud without a connection now use this one.
        for (const r of this.reposFor(u)) {
          const pol = this.store.policy(r.repo);
          if (pol?.cloud && !pol.cloud.connectionId && pol.cloud.enabledBy === u.login) this.store.setCloud(r.repo, { ...pol.cloud, connectionId: id }, pol.repair);
        }
        this.svc.logLine(`connection ${id} ${prev ? "replaced" : "created"} by ${u.login} (task ${triggerId})`);
        return json(200, { connection: this.publicConnection(conn), replaced: !!prev });
      }
      if (req.method === "DELETE" && p === "/api/onboarding/connection") {
        const c = this.myConnection(u);
        if (c) this.store.deleteConnection(c.id);
        return json(200, { disconnected: !!c });
      }
      if (req.method === "POST" && p === "/api/onboarding/connection/test") {
        const c = this.myConnection(u);
        if (!c) return json(400, { error: "connect a Claude task first" });
        const r = await this.requireRepo(u, String(body.repo ?? ""));
        return json(200, { test: await this.svc.cloud.testConnection(c, r.repo) });
      }
      if (req.method === "POST" && p === "/api/onboarding/repos/manual-workflow") {
        const r = await this.requireRepo(u, String(body.repo ?? ""));
        const c = this.myConnection(u);
        const insp = this.inspections.get(r.repo) ?? (await this.inspect(r.installationId, r.repo));
        if (!insp.supported) return json(409, { error: `not supported: ${insp.blockers[0]}` });
        const out = await this.svc.cloud.enableManualWorkflow(r.repo, u.login, { postgres: insp.postgres, connectionId: c?.id ?? null, webUrl: this.cfg.webUrl });
        this.cache.delete(`wf:${r.repo}`);
        return json(200, out);
      }
      if (req.method === "POST" && p === "/api/onboarding/repos/setup") {
        const r = await this.requireRepo(u, String(body.repo ?? ""));
        const c = this.myConnection(u);
        const insp = this.inspections.get(r.repo) ?? (await this.inspect(r.installationId, r.repo));
        if (!insp.supported) return json(409, { error: `not supported: ${insp.blockers[0]}` });
        const pr = await this.svc.cloud.openSetupPr(r.repo, u.login, { postgres: insp.postgres, connectionId: c?.id ?? null });
        this.cache.delete(`wf:${r.repo}`);
        return json(200, { setupPr: pr });
      }
      if (req.method === "POST" && p === "/api/onboarding/repos/settings") {
        const r = await this.requireRepo(u, String(body.repo ?? ""));
        const repair = this.svc.updateRepairPolicy(r.repo, { ...(body.autoRepair !== undefined ? { autoRepair: body.autoRepair === true } : {}), ...(body.maxRepairsPerPr !== undefined ? { maxRepairsPerPr: Number(body.maxRepairsPerPr) } : {}) });
        const pol = this.store.policy(r.repo);
        if (body.cloudEnabled === false && pol?.cloud) this.store.setCloud(r.repo, { ...pol.cloud, enabled: false }, repair);
        if (body.useMyConnection === true && pol?.cloud) this.store.setCloud(r.repo, { ...pol.cloud, connectionId: this.myConnection(u)?.id ?? null }, repair);
        if (body.docsOnlyPaths !== undefined) {
          // Lets checks be skipped, so repository admins only; stored here, never in the repository.
          if (!(await this.svc.hasAdminAccess(r.installationId, r.repo, u.login))) return json(403, { error: `only an admin of ${r.repo} can change documentation skipping` });
          const cur = this.store.policy(r.repo)?.cloud;
          if (!cur) return json(409, { error: "set up cloud checks for this repository first" });
          const n = normalizeDocPaths(body.docsOnlyPaths);
          if ("error" in n) return json(400, { error: n.error });
          const { docsSkip: _old, ...rest } = cur;
          this.store.setCloud(r.repo, n.paths.length ? { ...rest, docsSkip: { paths: n.paths, setBy: u.login, setAt: new Date().toISOString() } } : rest, repair);
          this.svc.logLine(`documentation skipping for ${r.repo} ${n.paths.length ? `set to ${n.paths.length} path(s)` : "turned off"} by ${u.login}`);
        }
        return json(200, { repair, cloud: this.store.policy(r.repo)?.cloud ?? null });
      }
    } catch (err) {
      if (err instanceof CloudHttpError) return json(err.status, { error: err.message });
      throw err;
    }
    return json(404, { error: "not found" });
  }
}
