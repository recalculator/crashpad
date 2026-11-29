import { normalizeRepoPath } from "../paths.ts";
import type { Source } from "../source.ts";
import { HttpError } from "./server.ts";

/**
 * A read-only view of one commit of a GitHub repository, read through GitHub's Git
 * Data API without downloading the repository. Setup-page inspection uses it so a large
 * unrelated asset (videos, datasets, vendored binaries) can't block a project whose
 * relevant files are small.
 *
 * - The commit's tree is listed once (`git/trees/<commit>?recursive=1`). If GitHub
 *   truncates that listing, directories are listed one at a time instead, and only the
 *   ones discovery asks about.
 * - File contents are fetched by blob SHA from that tree, so every read is pinned to the
 *   same commit even if the branch moves meanwhile.
 * - Existence checks never download content.
 * - Explicit limits: bytes per file, bytes in total, requests, and wall-clock time.
 *
 * A file that doesn't exist reads as null. A file that exists but couldn't be inspected
 * (over a limit, a symbolic link, in a directory GitHub listed incompletely) also reads as
 * null, and is recorded in `skipped` with the reason, so callers can tell the two apart.
 * GitHub errors (no access, rate limit, server errors) throw an HttpError: inspection
 * fails as a whole rather than reporting a half-read repository as complete.
 * Nothing read here is executed.
 */

export interface InspectLimits {
  /** Largest single file read, in bytes. */
  maxFileBytes: number;
  /** All file contents read, in bytes. */
  maxTotalBytes: number;
  /** GitHub API requests made for one inspection. */
  maxRequests: number;
  /** Wall-clock time for one inspection, in milliseconds. */
  deadlineMs: number;
}

export const DEFAULT_INSPECT_LIMITS: InspectLimits = { maxFileBytes: 2 * 1024 * 1024, maxTotalBytes: 12 * 1024 * 1024, maxRequests: 150, deadlineMs: 60_000 };

export interface Skipped {
  path: string;
  reason: string;
  /** True when trying again later could succeed (request or time budget), so the result isn't cached. */
  transient?: boolean;
}

type Entry = { kind: "file" | "dir" | "symlink" | "submodule"; sha: string; size?: number };
type Dir = { entries: Map<string, Entry>; complete: boolean };

const mib = (n: number) => (n < 1024 ? `${n} bytes` : n < 1024 * 1024 ? `${Math.round(n / 1024)} KiB` : `${(n / 1024 / 1024).toFixed(n < 10 * 1024 * 1024 ? 1 : 0)} MiB`);
const secs = (ms: number) => (ms < 1000 ? `${ms} ms` : `${Math.round(ms / 1000)} s`);

function kindOf(t: { type: string; mode: string }): Entry["kind"] {
  if (t.mode === "120000") return "symlink";
  if (t.type === "tree") return "dir";
  if (t.type === "commit") return "submodule";
  return "file";
}

export class GitHubTreeSource implements Source {
  readonly label: string;
  readonly skipped: Skipped[] = [];
  requests = 0;
  bytes = 0;
  /** Whether GitHub truncated the recursive listing (directories were then listed one by one). */
  truncated = false;
  private dirs = new Map<string, Dir | null>();
  private contents = new Map<string, string | null>();
  private started = Date.now();
  private apiUrl: string;
  private token: string;
  private repo: string;
  private commit: string;
  private limits: InspectLimits;
  private fetchImpl: typeof fetch;

  constructor(o: { apiUrl: string; token: string; repo: string; commit: string; limits?: Partial<InspectLimits>; fetchImpl?: typeof fetch }) {
    this.apiUrl = o.apiUrl.replace(/\/$/, "");
    this.token = o.token;
    this.repo = o.repo;
    this.commit = o.commit;
    this.limits = { ...DEFAULT_INSPECT_LIMITS, ...(o.limits ?? {}) };
    this.fetchImpl = o.fetchImpl ?? fetch;
    this.label = `GitHub ${o.repo}@${o.commit.slice(0, 12)}`;
  }

  /** List the commit's tree. Call once before reading; GitHub errors throw. */
  async load(): Promise<void> {
    const t = await this.json<{ truncated?: boolean; tree: Array<{ path: string; type: string; mode: string; sha: string; size?: number }> }>(`/git/trees/${this.commit}?recursive=1`);
    if (!t) throw new HttpError(502, `GitHub did not list the files of ${this.repo} at ${this.commit.slice(0, 12)}`);
    if (t.truncated) {
      // A partial recursive listing can't say what is missing. List directories on demand.
      this.truncated = true;
      return;
    }
    const root: Dir = { entries: new Map(), complete: true };
    this.dirs.set(".", root);
    for (const e of [...t.tree].sort((a, b) => a.path.length - b.path.length)) {
      const i = e.path.lastIndexOf("/");
      const parent = i < 0 ? "." : e.path.slice(0, i);
      const d = this.dirs.get(parent);
      if (!d) continue;
      const kind = kindOf(e);
      d.entries.set(e.path.slice(i + 1), { kind, sha: e.sha, ...(e.size !== undefined ? { size: e.size } : {}) });
      if (kind === "dir") this.dirs.set(e.path, { entries: new Map(), complete: true });
    }
  }

  private skip(path: string, reason: string, transient = false): null {
    if (!this.skipped.some((s) => s.path === path)) this.skipped.push({ path, reason, ...(transient ? { transient } : {}) });
    return null;
  }

  /** Why no further request may be made, or null. */
  private budget(): string | null {
    if (this.requests >= this.limits.maxRequests) return `the limit of ${this.limits.maxRequests} GitHub requests for one inspection was reached`;
    if (Date.now() - this.started > this.limits.deadlineMs) return `the ${secs(this.limits.deadlineMs)} time limit for one inspection was reached`;
    return null;
  }

  private async request(p: string, accept: string): Promise<Response> {
    this.requests++;
    const left = Math.max(1, this.limits.deadlineMs - (Date.now() - this.started));
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.apiUrl}/repos/${this.repo}${p}`, {
        headers: { authorization: `Bearer ${this.token}`, accept, "x-github-api-version": "2022-11-28", "user-agent": "crashpad-service" },
        signal: AbortSignal.timeout(Math.min(30_000, left)),
      });
    } catch (err) {
      const e = err as Error;
      throw new HttpError(504, e.name === "TimeoutError" || e.name === "AbortError" ? `GitHub didn't answer in time while Crashpad read ${this.repo}'s files; nothing was inspected. Try again.` : `couldn't reach GitHub to read ${this.repo}'s files (${e.message}); nothing was inspected`);
    }
    if (res.ok) return res;
    const text = await res.text().catch(() => "");
    let msg = text.slice(0, 200);
    try {
      msg = (JSON.parse(text) as { message?: string }).message ?? msg;
    } catch {
      /* raw text */
    }
    const remaining = res.headers.get("x-ratelimit-remaining");
    const reset = Number(res.headers.get("x-ratelimit-reset") ?? 0);
    const retryAfter = Number(res.headers.get("retry-after") ?? 0);
    if (res.status === 429 || ((res.status === 403 || res.status === 429) && (remaining === "0" || retryAfter > 0 || /rate limit/i.test(msg)))) {
      const when = reset ? ` after ${new Date(reset * 1000).toISOString().slice(11, 16)} UTC` : retryAfter ? ` in ${Math.ceil(retryAfter / 60)} minute(s)` : " in a few minutes";
      throw new HttpError(503, `GitHub's API rate limit was reached while Crashpad read ${this.repo}'s files, so nothing was inspected. Try again${when}.`);
    }
    if (res.status === 401 || res.status === 403 || res.status === 404) {
      throw new HttpError(502, `the Crashpad App can't read ${this.repo}'s files (GitHub answered ${res.status}: ${msg}). Check that the repository is still shared with the App and that the App has Contents: read permission.`);
    }
    if (res.status === 409) throw new HttpError(409, `${this.repo} has no files GitHub can list (${msg})`);
    throw new HttpError(502, `GitHub returned an error (${res.status}: ${msg}) while Crashpad read ${this.repo}'s files; nothing was inspected. Try again.`);
  }

  private async json<T>(p: string): Promise<T | null> {
    const res = await this.request(p, "application/vnd.github+json");
    return (await res.json()) as T;
  }

  /** A directory's direct entries; null if it doesn't exist; "unknown" if that can't be told. */
  private async dir(norm: string): Promise<Dir | null | "unknown"> {
    if (this.dirs.has(norm)) return this.dirs.get(norm)!;
    if (!this.truncated) return null;
    let sha = this.commit;
    if (norm !== ".") {
      const i = norm.lastIndexOf("/");
      const parent = await this.dir(i < 0 ? "." : norm.slice(0, i));
      if (parent === "unknown") return "unknown";
      const e = parent?.entries.get(norm.slice(i + 1));
      if (!e) {
        if (parent && !parent.complete) return "unknown";
        this.dirs.set(norm, null);
        return null;
      }
      if (e.kind !== "dir") {
        this.dirs.set(norm, null);
        return null;
      }
      sha = e.sha;
    }
    const stop = this.budget();
    if (stop) {
      this.skip(norm === "." ? "(repository root)" : `${norm}/`, `not listed: ${stop}`, true);
      return "unknown";
    }
    const t = await this.json<{ truncated?: boolean; tree: Array<{ path: string; type: string; mode: string; sha: string; size?: number }> }>(`/git/trees/${sha}`);
    const d: Dir = { entries: new Map(), complete: !t?.truncated };
    for (const e of t?.tree ?? []) d.entries.set(e.path, { kind: kindOf(e), sha: e.sha, ...(e.size !== undefined ? { size: e.size } : {}) });
    if (!d.complete) this.skip(norm === "." ? "(repository root)" : `${norm}/`, "GitHub listed this directory incompletely (too many entries)");
    this.dirs.set(norm, d);
    return d;
  }

  /** The entry at a path; null if it doesn't exist; "unknown" (recorded in `skipped`) if that can't be told. */
  private async entry(rel: string): Promise<{ norm: string; e: Entry | null } | "unknown"> {
    const norm = normalizeRepoPath(rel);
    const i = norm.lastIndexOf("/");
    const d = await this.dir(i < 0 ? "." : norm.slice(0, i));
    if (d === "unknown") {
      this.skip(norm, "its directory couldn't be listed completely");
      return "unknown";
    }
    const e = d?.entries.get(norm.slice(i + 1)) ?? null;
    if (!e && d && !d.complete) {
      this.skip(norm, "its directory was listed incompletely by GitHub, so whether it exists is unknown");
      return "unknown";
    }
    return { norm, e };
  }

  /** Whether a regular file exists, without downloading it. */
  async exists(rel: string): Promise<boolean> {
    const r = await this.entry(rel);
    if (r === "unknown" || !r.e) return false;
    if (r.e.kind === "symlink") return this.skip(r.norm, "it is a symbolic link, which Crashpad doesn't follow") ?? false;
    return r.e.kind === "file";
  }

  async readFile(rel: string): Promise<string | null> {
    const norm = normalizeRepoPath(rel);
    if (this.contents.has(norm)) return this.contents.get(norm)!;
    const r = await this.entry(norm);
    if (r === "unknown" || !r.e) return null;
    const e = r.e;
    if (e.kind === "symlink") return this.skip(norm, "it is a symbolic link, which Crashpad doesn't follow");
    if (e.kind !== "file") return null;
    const size = e.size ?? 0;
    if (size > this.limits.maxFileBytes) return this.skip(norm, `it is ${mib(size)}, over the ${mib(this.limits.maxFileBytes)} limit for one file`);
    if (this.bytes + size > this.limits.maxTotalBytes) return this.skip(norm, `reading it would pass the ${mib(this.limits.maxTotalBytes)} limit for one inspection`);
    const stop = this.budget();
    if (stop) return this.skip(norm, `not read: ${stop}`, true);
    const res = await this.request(`/git/blobs/${e.sha}`, "application/vnd.github.raw+json");
    const buf = Buffer.from(await res.arrayBuffer());
    this.bytes += buf.length;
    if (buf.length > this.limits.maxFileBytes) return this.skip(norm, `it is ${mib(buf.length)}, over the ${mib(this.limits.maxFileBytes)} limit for one file`);
    const text = buf.toString("utf8");
    this.contents.set(norm, text);
    return text;
  }

  private async list(rel: string, want: (e: Entry) => boolean): Promise<string[] | null> {
    const norm = normalizeRepoPath(rel);
    const d = await this.dir(norm);
    if (d === "unknown") {
      this.skip(`${norm}/`, "this directory couldn't be listed");
      return null;
    }
    if (!d) return null;
    return [...d.entries].filter(([, e]) => want(e)).map(([n]) => n).sort();
  }

  listFiles(rel: string): Promise<string[] | null> {
    return this.list(rel, (e) => e.kind === "file");
  }

  listDirs(rel: string): Promise<string[] | null> {
    return this.list(rel, (e) => e.kind === "dir");
  }
}
