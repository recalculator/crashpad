import { createHmac, generateKeyPairSync, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { discoverNode } from "../../src/discovery/node.ts";
import { git, gitOut } from "../../src/git.ts";
import { GitHubTreeSource, type InspectLimits } from "../../src/service/github-tree-source.ts";
import { CrashpadService } from "../../src/service/server.ts";
import { FsSource } from "../../src/source.ts";
import { tempDir } from "../helpers/project.ts";
import { FakeGitHubServer } from "../helpers/fake-github-server.ts";

/**
 * Setup-page inspection reads only the files discovery needs, through GitHub's Git Data
 * API, at one commit, within limits. Regression for "the repository archive is too large
 * to inspect here" (the whole repository used to be downloaded as one archive).
 * REAL: the service over HTTP, discovery, Git (bare repositories stand in for GitHub's
 * storage). FAKE: GitHub's API (test/helpers/fake-github-server.ts). Every repository
 * here is a synthetic fixture created by this test.
 */

const SECRET = "webhook-secret-for-tests";
const MiB = 1024 * 1024;
const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, publicKeyEncoding: { type: "spki", format: "pem" }, privateKeyEncoding: { type: "pkcs8", format: "pem" } });
let gh: FakeGitHubServer;
const services: CrashpadService[] = [];
const workdirs = new Map<string, string>();
let delivery = 0;

const REPOS = ["acme/big-assets", "acme/big-spec", "acme/huge-package", "acme/truncated", "acme/truncated-dir", "acme/denied", "acme/rate-limited", "acme/budget"];

/** A small supported Node.js + PostgreSQL project. */
function project(): Record<string, string | Buffer> {
  return {
    "package.json": JSON.stringify({ name: "notes", private: true, scripts: { start: "node server.js", test: "node --test" }, dependencies: { pg: "^8.11.0" } }, null, 2),
    "server.js": "require('http').createServer((q, s) => s.end('ok')).listen(process.env.PORT);\n",
    "db/migrations/001_init.sql": "CREATE TABLE notes (id serial PRIMARY KEY, body text NOT NULL);\n",
    "db/seed.sql": "INSERT INTO notes (body) VALUES ('hello');\n",
    "crashpad.checks.json": JSON.stringify({ version: 1, checks: [] }),
    "crashpad.http.json": JSON.stringify({ version: 1, scenarios: [] }),
    "openapi.yaml": "openapi: 3.0.3\ninfo: { title: notes, version: '1' }\npaths:\n  /health:\n    get:\n      responses: { '200': { description: ok } }\n",
    ".env.example": "DATABASE_URL=\nPORT=3000\n",
  };
}

async function makeRepo(full: string, files: Record<string, string | Buffer>): Promise<void> {
  const root = tempDir();
  const bare = path.join(root, "bare.git");
  const work = path.join(root, "work");
  await git(root, ["init", "-q", "--bare", "-b", "main", bare]);
  await git(root, ["init", "-q", "-b", "main", work]);
  for (const [f, c] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(work, f)), { recursive: true });
    fs.writeFileSync(path.join(work, f), c);
  }
  const env = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.test", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.test" };
  await git(work, ["add", "-A"], { env });
  await git(work, ["commit", "-q", "-m", "fixture"], { env });
  await git(work, ["push", "-q", bare, "main"]);
  gh.bareRepos.set(full, bare);
  workdirs.set(full, work);
}

async function startService(limits?: Partial<InspectLimits>) {
  const svc = new CrashpadService({ appId: gh.appId, privateKeyPem: privateKey, webhookSecret: SECRET, apiUrl: gh.url, webUrl: gh.url, clientId: gh.clientId, clientSecret: "fake-client-secret", appSlug: gh.slug, dataFile: path.join(tempDir(), "state.json"), publicUrl: "https://crashpad.example.test", crashpadCommit: "c".repeat(40), reconcileIntervalMs: 0, ...(limits ? { inspectLimits: limits } : {}) });
  services.push(svc);
  const url = `http://127.0.0.1:${await svc.listen(0)}`;
  const body = JSON.stringify({ action: "created", installation: { id: 7, account: { login: "acme" }, repository_selection: "selected" }, repositories: REPOS.map((full_name) => ({ full_name })) });
  await fetch(`${url}/github/webhook`, { method: "POST", headers: { "x-github-event": "installation", "x-hub-signature-256": `sha256=${createHmac("sha256", SECRET).update(body).digest("hex")}`, "x-github-delivery": `i${++delivery}`, "content-type": "application/json" }, body });
  const start = await fetch(`${url}/auth/github/start`, { redirect: "manual" });
  let cookie = start.headers.get("set-cookie")!.split(";")[0]!;
  const toGitHub = await fetch(start.headers.get("location")!, { redirect: "manual" });
  const back = new URL(toGitHub.headers.get("location")!);
  const cb = await fetch(`${url}${back.pathname}${back.search}`, { redirect: "manual", headers: { cookie } });
  cookie = cb.headers.get("set-cookie")!.split(";")[0]!;
  const csrf = ((await (await fetch(`${url}/api/onboarding/state`, { headers: { cookie } })).json()) as any).csrf as string;
  const inspect = async (repo: string) => {
    const r = await fetch(`${url}/api/onboarding/inspect`, { method: "POST", headers: { cookie, "x-crashpad-csrf": csrf, "content-type": "application/json" }, body: JSON.stringify({ repo }) });
    return { status: r.status, json: (await r.json()) as any };
  };
  const state = async () => (await (await fetch(`${url}/api/onboarding/state`, { headers: { cookie } })).json()) as any;
  return { svc, url, inspect, state };
}

const blobSha = (repo: string, file: string) => gitOut(gh.bareRepos.get(repo)!, ["rev-parse", `main:${file}`]);
const blobReads = () => gh.requests.filter((r) => r.includes("/git/blobs/"));

let main: Awaited<ReturnType<typeof startService>>;

beforeAll(async () => {
  gh = new FakeGitHubServer(publicKey);
  await gh.start();
  gh.users.set("maintainer", { id: 1, login: "maintainer", installations: [7] });
  gh.installationRepos.set(7, REPOS);
  gh.permissions.set("maintainer", "admin");
  // 65 MiB of incompressible media: larger than the old 60 MiB archive limit on its own.
  const video = randomBytes(65 * MiB);
  // A lockfile over the per-file limit: discovery only needs to know it exists.
  const lockfile = JSON.stringify({ name: "notes", lockfileVersion: 3, packages: { "": {} }, padding: "x".repeat(3 * MiB) });
  await makeRepo("acme/big-assets", { ...project(), "package-lock.json": lockfile, "assets/demo.mp4": video, "public/textures/atlas.bin": randomBytes(4 * MiB) });
  await makeRepo("acme/big-spec", { ...project(), "openapi.yaml": `openapi: 3.0.3\ninfo: { title: notes, version: '1' }\npaths: {}\n# ${"x".repeat(3 * MiB)}\n` });
  await makeRepo("acme/huge-package", { ...project(), "package.json": JSON.stringify({ name: "notes", scripts: { start: "node server.js" }, description: "y".repeat(3 * MiB) }) });
  for (const r of ["acme/truncated", "acme/truncated-dir", "acme/denied", "acme/rate-limited", "acme/budget"]) await makeRepo(r, project());
  main = await startService();
}, 180_000);

afterAll(async () => {
  for (const s of services) await s.close();
  await gh?.stop();
});

describe("setup-page inspection reads files selectively", () => {
  it("inspects a supported project with large unrelated assets without downloading them", async () => {
    gh.requests = [];
    const { status, json: i } = await main.inspect("acme/big-assets");
    expect(i.error ?? null).toBeNull();
    expect(status).toBe(200);
    expect(i.supported).toBe(true);
    expect(i.complete).toBe(true);
    expect(i.skipped).toEqual([]);
    expect(i.areas).toEqual({ database: "detected", api: "detected", config: "detected", permissions: "detected", workflows: "detected" });
    expect(i.facts.join("\n")).toMatch(/using npm with package-lock\.json/);
    // No archive, no asset and no lockfile download: only the small files discovery reads.
    expect(gh.requests.some((r) => r.includes("/tarball"))).toBe(false);
    const reads = blobReads().join("\n");
    for (const f of ["assets/demo.mp4", "public/textures/atlas.bin", "package-lock.json"]) expect(reads).not.toContain(await blobSha("acme/big-assets", f));
    expect(blobReads().length).toBeLessThanOrEqual(6);
    // Every read is pinned to the commit the default branch pointed at.
    const head = await gitOut(gh.bareRepos.get("acme/big-assets")!, ["rev-parse", "main"]);
    expect(i.sha).toBe(head);
    expect(gh.requests.filter((r) => r.includes("/git/trees/"))).toEqual([`GET /repos/acme/big-assets/git/trees/${head}?recursive=1`]);
  });

  it("finds exactly what discovery finds in a full checkout of the same commit", async () => {
    const d = await discoverNode(new FsSource(workdirs.get("acme/big-assets")!), ".");
    const { json: i } = await main.inspect("acme/big-assets");
    expect(i.facts).toEqual(d.facts.slice(0, 40));
    expect(i.missing).toEqual(d.missing.slice(0, 40).map((m) => ({ area: m.area, message: m.message })));
  });

  it("reports a relevant file over the per-file limit as not inspected, never as detected or missing", async () => {
    const { status, json: i } = await main.inspect("acme/big-spec");
    expect(status).toBe(200);
    expect(i.supported).toBe(true);
    expect(i.complete).toBe(false);
    expect(i.areas.api).toBe("not-inspected");
    expect(i.areas.database).toBe("detected");
    expect(i.skipped).toEqual([{ path: "openapi.yaml", reason: "it is 3.0 MiB, over the 2.0 MiB limit for one file" }]);
    // Not confused with a missing contract.
    expect(i.missing.map((m: any) => m.message).join("\n")).not.toMatch(/no OpenAPI document found|there is no OpenAPI document/);
    expect(blobReads().join("\n")).not.toContain(await blobSha("acme/big-spec", "openapi.yaml"));
  });

  it("blocks with an explicit reason when package.json itself can't be inspected", async () => {
    const { json: i } = await main.inspect("acme/huge-package");
    expect(i.supported).toBe(false);
    expect(i.complete).toBe(false);
    expect(i.blockers[0]).toMatch(/^package\.json couldn't be inspected: it is 3\.0 MiB, over the 2\.0 MiB limit/);
  });

  it("lists directories one by one when GitHub truncates the recursive listing, with the same result", async () => {
    gh.truncateRecursiveTrees = 2;
    gh.requests = [];
    try {
      const { json: i } = await main.inspect("acme/truncated");
      expect(i.supported).toBe(true);
      expect(i.complete).toBe(true);
      expect(i.areas).toEqual({ database: "detected", api: "detected", config: "detected", permissions: "detected", workflows: "detected" });
      expect(gh.requests.filter((r) => /\/git\/trees\/[0-9a-f]{40}$/.test(r)).length).toBeGreaterThan(1);
    } finally {
      gh.truncateRecursiveTrees = null;
    }
  });

  it("reports a directory GitHub lists incompletely as not inspected", async () => {
    gh.truncateRecursiveTrees = 0;
    gh.truncateTrees.add(await gitOut(gh.bareRepos.get("acme/truncated-dir")!, ["rev-parse", "main:db/migrations"]));
    try {
      const { json: i } = await main.inspect("acme/truncated-dir");
      expect(i.complete).toBe(false);
      expect(i.skipped.map((s: any) => s.path)).toContain("db/migrations/");
      expect(i.areas.database).toBe("not-inspected");
    } finally {
      gh.truncateRecursiveTrees = null;
      gh.truncateTrees.clear();
    }
  });

  it("explains a permission error, keeps nothing as inspected, and recovers on retry", async () => {
    gh.failNext.push({ path: /\/repos\/acme\/denied\/git\/trees\//, status: 403, message: "Resource not accessible by integration" });
    const r = await main.inspect("acme/denied");
    expect(r.status).toBe(502);
    expect(r.json.error).toMatch(/the Crashpad App can't read acme\/denied's files \(GitHub answered 403: Resource not accessible by integration\).*Contents: read/);
    let repo = (await main.state()).repos.find((x: any) => x.repo === "acme/denied");
    expect(repo.inspection).toBeNull();
    expect(repo.checks.inspected).toBe("not-inspected");
    expect(repo.inspectError.message).toMatch(/can't read acme\/denied's files/);
    expect((await main.inspect("acme/denied")).json.supported).toBe(true);
    repo = (await main.state()).repos.find((x: any) => x.repo === "acme/denied");
    expect(repo.inspectError).toBeNull();
  });

  it("explains a rate limit on the listing or on a file read, and reports nothing as inspected", async () => {
    const reset = Math.floor(Date.UTC(2030, 0, 1, 12, 34) / 1000);
    gh.failNext.push({ path: /\/repos\/acme\/rate-limited\/git\/trees\//, status: 403, message: "API rate limit exceeded for installation ID 7.", headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(reset) } });
    let r = await main.inspect("acme/rate-limited");
    expect(r.status).toBe(503);
    expect(r.json.error).toBe("GitHub's API rate limit was reached while Crashpad read acme/rate-limited's files, so nothing was inspected. Try again after 12:34 UTC.");
    gh.failNext.push({ path: /\/repos\/acme\/rate-limited\/git\/blobs\//, status: 429, message: "You have exceeded a secondary rate limit.", headers: { "retry-after": "60" } });
    r = await main.inspect("acme/rate-limited");
    expect(r.status).toBe(503);
    expect(r.json.error).toMatch(/rate limit was reached.*nothing was inspected\. Try again in 1 minute\(s\)\./);
    expect((await main.state()).repos.find((x: any) => x.repo === "acme/rate-limited").inspection).toBeNull();
    expect((await main.inspect("acme/rate-limited")).json.complete).toBe(true);
  });

  it("stops at the request limit, marks what it couldn't read, and doesn't keep the partial result", async () => {
    const small = await startService({ maxRequests: 3 });
    gh.requests = [];
    const { json: i } = await small.inspect("acme/budget");
    expect(i.complete).toBe(false);
    expect(i.skipped.length).toBeGreaterThan(0);
    for (const s of i.skipped) expect(s.reason).toMatch(/limit of 3 GitHub requests/);
    expect(Object.values(i.areas)).toContain("not-inspected");
    expect(gh.requests.filter((r) => /^GET \/repos\/acme\/budget\/git\/(trees|blobs)\//.test(r)).length).toBeLessThanOrEqual(3);
    // Retrying reads again instead of serving the partial result.
    await small.inspect("acme/budget");
    expect(gh.requests.filter((r) => r.includes("/repos/acme/budget/git/trees/")).length).toBe(2);
  });

  it("stops at the total byte limit and at the time limit", async () => {
    const tok = (await main.svc.app.installationToken(7, { repositories: ["budget"], permissions: { contents: "read", metadata: "read" } })).token;
    const commit = await gitOut(gh.bareRepos.get("acme/budget")!, ["rev-parse", "main"]);
    const bytes = new GitHubTreeSource({ apiUrl: gh.url, token: tok, repo: "acme/budget", commit, limits: { maxTotalBytes: 200 } });
    await bytes.load();
    expect(await bytes.readFile("package.json")).not.toBeNull();
    expect(await bytes.readFile("openapi.yaml")).toBeNull();
    expect(bytes.skipped).toEqual([{ path: "openapi.yaml", reason: "reading it would pass the 200 bytes limit for one inspection" }]);
    // Missing files stay missing, not skipped.
    expect(await bytes.readFile("does/not/exist.json")).toBeNull();
    expect(bytes.skipped).toHaveLength(1);
    const slow = new GitHubTreeSource({ apiUrl: gh.url, token: tok, repo: "acme/budget", commit, limits: { deadlineMs: 400 } });
    await slow.load();
    await new Promise((r) => setTimeout(r, 450));
    expect(await slow.readFile("package.json")).toBeNull();
    expect(slow.skipped[0]).toEqual({ path: "package.json", reason: "not read: the 400 ms time limit for one inspection was reached", transient: true });
  });

  it("can only read repositories the installation token is scoped to", async () => {
    const tok = (await main.svc.app.installationToken(7, { repositories: ["budget"], permissions: { contents: "read", metadata: "read" } })).token;
    const commit = await gitOut(gh.bareRepos.get("acme/big-spec")!, ["rev-parse", "main"]);
    const other = new GitHubTreeSource({ apiUrl: gh.url, token: tok, repo: "acme/big-spec", commit });
    await expect(other.load()).rejects.toThrow(/can't read acme\/big-spec's files \(GitHub answered 403/);
  });
});
