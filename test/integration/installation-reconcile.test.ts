import { createHmac, generateKeyPairSync } from "node:crypto";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CrashpadService } from "../../src/service/server.ts";
import { tempDir } from "../helpers/project.ts";
import { FakeGitHubServer } from "../helpers/fake-github-server.ts";

/**
 * Repository discovery when GitHub's installation webhooks are missed (for example while
 * the service restarts during a deploy). REAL: the service over HTTP and its setup page
 * API. FAKE: GitHub (test/helpers/fake-github-server.ts).
 */

const SECRET = "webhook-secret-for-tests";
let gh: FakeGitHubServer;
let svc: CrashpadService;
let url: string;
let cookie = "";
let delivery = 0;

async function hook(event: string, payload: object) {
  const body = JSON.stringify(payload);
  const sig = `sha256=${createHmac("sha256", SECRET).update(body).digest("hex")}`;
  const r = await fetch(`${url}/github/webhook`, { method: "POST", headers: { "x-github-event": event, "x-hub-signature-256": sig, "x-github-delivery": `r${++delivery}`, "content-type": "application/json" }, body });
  return { status: r.status, body: (await r.json()) as any };
}

async function state(): Promise<any> {
  const r = await fetch(`${url}/api/onboarding/state`, { headers: { cookie } });
  return r.json();
}

const repos = (st: any) => (st.repos as Array<{ repo: string }>).map((r) => r.repo);

function pr(n: number, repo: string) {
  return {
    action: "opened",
    number: n,
    installation: { id: 7 },
    repository: { full_name: repo },
    sender: { login: "maintainer" },
    pull_request: { number: n, head: { sha: "a".repeat(40), ref: "change", repo: { full_name: repo } }, base: { sha: "b".repeat(40), ref: "main", repo: { full_name: repo } }, user: { login: "maintainer", type: "User" }, author_association: "OWNER" },
  };
}

beforeAll(async () => {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, publicKeyEncoding: { type: "spki", format: "pem" }, privateKeyEncoding: { type: "pkcs8", format: "pem" } });
  gh = new FakeGitHubServer(publicKey);
  await gh.start();
  gh.users.set("maintainer", { id: 1, login: "maintainer", installations: [7] });
  gh.installationRepos.set(7, ["acme/notes"]);
  gh.installationRepos.set(8, ["other/private"]);
  svc = new CrashpadService({ appId: gh.appId, privateKeyPem: privateKey, webhookSecret: SECRET, apiUrl: gh.url, webUrl: gh.url, clientId: gh.clientId, clientSecret: "fake-client-secret", appSlug: gh.slug, dataFile: path.join(tempDir(), "state.json"), publicUrl: "https://crashpad.example.test", crashpadCommit: "c".repeat(40), reconcileIntervalMs: 0 });
  url = `http://127.0.0.1:${await svc.listen(0)}`;
  // The installations were recorded through webhooks while the service was up.
  await hook("installation", { action: "created", installation: { id: 7, account: { login: "acme" }, repository_selection: "selected" }, repositories: [{ full_name: "acme/notes" }] });
  await hook("installation", { action: "created", installation: { id: 8, account: { login: "other" }, repository_selection: "selected" }, repositories: [{ full_name: "other/private" }] });
  // Sign in through the redirect flow.
  const start = await fetch(`${url}/auth/github/start`, { redirect: "manual" });
  cookie = start.headers.get("set-cookie")!.split(";")[0]!;
  const toGitHub = await fetch(start.headers.get("location")!, { redirect: "manual" });
  const back = new URL(toGitHub.headers.get("location")!);
  const cb = await fetch(`${url}${back.pathname}${back.search}`, { redirect: "manual", headers: { cookie } });
  cookie = cb.headers.get("set-cookie")!.split(";")[0]!;
});

afterAll(async () => {
  await svc?.close();
  await gh?.stop();
});

describe("repository discovery recovers from missed installation webhooks", () => {
  it("shows a repository added on GitHub when its installation_repositories webhook never arrived", async () => {
    expect(repos(await state())).toEqual(["acme/notes"]);
    // The owner adds a repository; the webhook is lost (no hook() call).
    gh.installationRepos.set(7, ["acme/notes", "acme/added"]);
    expect(repos(await state())).toEqual(["acme/added", "acme/notes"]);
    expect(svc.store.repoAllowed(7, "acme/added")).toBe(true);
  });

  it("never shows another installation's repositories, even ones the service knows", async () => {
    expect(repos(await state())).not.toContain("other/private");
  });

  it("serves a pull request from a newly added repository instead of ignoring it", async () => {
    gh.installationRepos.set(7, ["acme/notes", "acme/added", "acme/late"]);
    const r = await hook("pull_request", pr(5, "acme/late"));
    expect(r.body.ignored).toBeUndefined();
    expect(r.body.status).toBe("queued");
    // A repository that is not in the selection is still refused.
    expect((await hook("pull_request", pr(6, "acme/not-selected"))).body.ignored).toMatch(/not in this installation's selection/);
  });

  it("stops serving a repository whose access was removed, and cancels its pending work", async () => {
    gh.installationRepos.set(7, ["acme/notes", "acme/added"]);
    expect(repos(await state())).toEqual(["acme/added", "acme/notes"]);
    expect(svc.store.repoAllowed(7, "acme/late")).toBe(false);
    expect(svc.store.jobs().find((j) => j.repo === "acme/late")?.status).toBe("cancelled");
  });

  it("reads every page of a large selection", async () => {
    const many = Array.from({ length: 230 }, (_, i) => `acme/r${String(i).padStart(3, "0")}`);
    gh.installationRepos.set(7, many);
    gh.requests = [];
    expect(repos(await state())).toHaveLength(230);
    expect(gh.requests.filter((r) => r.startsWith("GET /installation/repositories")).length).toBe(3);
  });

  it("keeps the last known repositories on a transient error or rate limit, explains it, and recovers", async () => {
    gh.installationRepos.set(7, ["acme/notes"]);
    await state();
    gh.installationRepos.set(7, ["acme/notes", "acme/after-outage"]);
    gh.failNext.push({ path: /^\/installation\/repositories$/, status: 502, message: "Bad Gateway" });
    let st = await state();
    expect(repos(st)).toEqual(["acme/notes"]);
    expect(st.syncErrors.join(" ")).toMatch(/showing the last known repositories/);
    gh.failNext.push({ path: /^\/app\/installations\/7$/, status: 403, message: "API rate limit exceeded for installation" });
    st = await state();
    expect(repos(st)).toEqual(["acme/notes"]);
    expect(st.syncErrors.join(" ")).toMatch(/rate limit was reached/);
    st = await state();
    expect(repos(st)).toEqual(["acme/after-outage", "acme/notes"]);
    expect(st.syncErrors).toEqual([]);
  });

  it("respects a suspended installation and one that was uninstalled while webhooks were missed", async () => {
    gh.installationInfo.set(7, { account: "acme", selection: "selected", suspended: true });
    expect(repos(await state())).toEqual([]);
    expect(svc.store.repoAllowed(7, "acme/notes")).toBe(false);
    gh.installationInfo.set(7, { account: "acme", selection: "selected" });
    expect(repos(await state())).toEqual(["acme/after-outage", "acme/notes"]);
    gh.installationInfo.set(7, { account: "acme", selection: "selected", deleted: true });
    expect(repos(await state())).toEqual([]);
    expect(svc.store.installation(7)).toBeNull();
  });
});
