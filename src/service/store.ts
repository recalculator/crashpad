import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Sealed } from "../cloud/secrets.ts";
import type { RepairPolicy } from "./policy.ts";

export interface Installation {
  id: number;
  account: string;
  /** "all" or "selected", as chosen by the owner when installing the App. */
  repositorySelection: "all" | "selected";
  /** Repositories the App can access (full names, lowercased) as reported by GitHub. */
  repositories: string[];
  suspended: boolean;
}

export interface Companion {
  id: string;
  /** sha256 of the companion token; the token itself is never stored. */
  tokenHash: string;
  githubUserId: number;
  login: string;
  /** Installations the paired GitHub user could access when pairing. */
  installations: number[];
  name: string;
  createdAt: string;
  lastSeen: string | null;
  version: string | null;
  claude: { ready: boolean; message: string } | null;
  revoked: boolean;
}

export type JobStatus = "awaiting-approval" | "queued" | "leased" | "completed" | "superseded" | "cancelled" | "failed";

export interface Job {
  id: string;
  kind: "check" | "repair";
  installationId: number;
  repo: string;
  prNumber: number;
  headSha: string;
  baseSha: string;
  headRef: string;
  baseRef: string;
  trusted: boolean;
  repairable: boolean;
  policyReason: string;
  status: JobStatus;
  dedupeKey: string;
  checkRunId: number | null;
  leasedBy: string | null;
  leaseExpires: number | null;
  attempts: number;
  createdAt: string;
  updatedAt: string;
  trigger?: "auto" | "requested";
  requestedBy?: string;
  result?: { exitCode: number; headline: string; prUrl?: string; message?: string };
  supersededBy?: string;
  /** Repair jobs: the fix branch they published (its PR is checked against this job's baseline). */
  fixBranch?: string;
  /** Where the work runs: the owner's companion (default) or the cloud path (GitHub Actions + Claude task). */
  runner?: "companion" | "cloud";
  cloud?: CloudJobState;
}

/** Cloud-path progress of a job. Launching a Claude session is recorded separately from any result. */
export interface CloudJobState {
  /** The GitHub Actions run currently executing this job, and the hash of its one-time report secret. */
  actionsRunId?: string;
  runSecretHash?: string;
  /** Check jobs: the report as published (the input of a later repair). */
  reportMarkdown?: string;
  testCommands?: string[];
  /** Repair jobs. */
  phase?: "launching" | "launched" | "verifying" | "done";
  branch?: string;
  sessionUrl?: string;
  launchedAt?: string;
  /** A launch Anthropic refused does not count against the repair limits. */
  launchFailed?: boolean;
  proposalSha?: string;
  /** The proposer's own commit message: shown as its statement, never as evidence. */
  proposalMessage?: string;
}

export interface User {
  id: number;
  login: string;
  /** The user's GitHub token from sign-in (encrypted), used to list the installations they can access. */
  token: Sealed | null;
  tokenExpiresAt: string | null;
  installations: number[];
  /** Onboarding choices, kept so the wizard resumes where the user left it. */
  wizard: { choice?: "subscription"; selected?: string[] };
  updatedAt: string;
}

export interface Session {
  userId: number | null;
  csrf: string;
  createdAt: string;
  expiresAt: number;
  /** OAuth round trip in progress. */
  oauthState?: string;
  device?: { deviceCode: Sealed; userCode: string; verificationUri: string; interval: number; expiresAt: number };
}

/** A Claude cloud task connected for repairs. The trigger token is stored encrypted and never returned. */
export interface Connection {
  id: string;
  ownerId: number;
  ownerLogin: string;
  triggerId: string;
  token: Sealed;
  createdAt: string;
  updatedAt: string;
  /** The last "Test connection": a launch is recorded apart from a verified handoff. */
  test?: { at: string; repo: string; branch: string; commit: string; nonce: string; launched: boolean; sessionUrl?: string; message: string; handoffVerifiedAt?: string; handoffSha?: string };
  lastError?: { at: string; failure: string; message: string };
  /** Repositories whose handoff this task has proven (kept per repository; cleared when the task is replaced). */
  verified?: Record<string, { at: string; sha: string; branch: string }>;
}

/** The verified handoff for one repository, including one recorded before handoffs were kept per repository. */
export function verifiedHandoff(c: Connection | null | undefined, repo: string): { at: string; sha: string; branch: string } | null {
  if (!c) return null;
  const v = c.verified?.[repo.toLowerCase()];
  if (v) return v;
  const t = c.test;
  return t && t.repo.toLowerCase() === repo.toLowerCase() && t.handoffVerifiedAt ? { at: t.handoffVerifiedAt, sha: t.handoffSha ?? "", branch: t.branch } : null;
}

export interface CloudRepo {
  enabled: boolean;
  connectionId: string | null;
  enabledBy: string;
  enabledAt: string;
  setupPr?: { number: number; url: string; blobSha: string; branch: string };
  /**
   * The workflow was handed to the owner to add themselves (no Workflows permission
   * needed by the App). `blobSha` is the Git blob of the exact generated file.
   */
  manualWorkflow?: { blobSha: string; at: string; normalizedSha256?: string };
  /** The first report a workflow run delivered: repository execution is verified. */
  firstReport?: { at: string; actionsRunId: string; sha: string };
  /**
   * The name of the check run Crashpad publishes for this repository. Recorded when the
   * repository is first set up, because branch rules require a check by name. Records from
   * before this field existed have none and keep the original name ("Crashpad").
   */
  checkName?: string;
  /**
   * Documentation skipping, set by a repository admin on the setup page (never read from the
   * repository, so a pull request can't turn on its own skip). Absent: every PR is checked.
   */
  docsSkip?: { paths: string[]; setBy: string; setAt: string };
}

export interface RepoPolicy {
  repair: RepairPolicy;
  cloud?: CloudRepo;
}

interface State {
  installations: Record<string, Installation>;
  companions: Record<string, Companion>;
  jobs: Record<string, Job>;
  repoPolicies: Record<string, RepoPolicy>;
  deliveries: string[];
  users: Record<string, User>;
  sessions: Record<string, Session>;
  connections: Record<string, Connection>;
}

export function hashToken(t: string): string {
  return createHash("sha256").update(t).digest("hex");
}

/** In-memory state persisted to a JSON file (atomic rename). One service process. */
export class ServiceStore {
  private s: State;
  private file: string | null;
  constructor(file: string | null) {
    this.file = file;
    this.s = { installations: {}, companions: {}, jobs: {}, repoPolicies: {}, deliveries: [], users: {}, sessions: {}, connections: {} };
    if (file && fs.existsSync(file)) this.s = { ...this.s, ...JSON.parse(fs.readFileSync(file, "utf8")) };
  }

  save(): void {
    if (!this.file) return;
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.s, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }

  /** Whether state can be persisted (the directory exists or can be created, and is writable). */
  writable(): boolean {
    if (!this.file) return true;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
      fs.accessSync(path.dirname(this.file), fs.constants.W_OK);
      return true;
    } catch {
      return false;
    }
  }

  /** Replayed webhook deliveries are ignored (GitHub may redeliver). */
  seenDelivery(id: string | undefined): boolean {
    if (!id) return false;
    if (this.s.deliveries.includes(id)) return true;
    this.s.deliveries.push(id);
    if (this.s.deliveries.length > 5000) this.s.deliveries.splice(0, 1000);
    return false;
  }

  installationList(): Installation[] {
    return Object.values(this.s.installations);
  }
  installation(id: number): Installation | null {
    return this.s.installations[String(id)] ?? null;
  }
  putInstallation(i: Installation): void {
    this.s.installations[String(i.id)] = i;
    this.save();
  }
  deleteInstallation(id: number): void {
    delete this.s.installations[String(id)];
    for (const j of Object.values(this.s.jobs)) if (j.installationId === id && isActive(j)) this.update(j, { status: "cancelled" });
    this.save();
  }

  /** The App can act on `repo` through `installationId` only if the owner's selection includes it. */
  repoAllowed(installationId: number, repo: string): boolean {
    const i = this.installation(installationId);
    if (!i || i.suspended) return false;
    return i.repositories.includes(repo.toLowerCase());
  }

  createCompanion(c: Omit<Companion, "id" | "tokenHash" | "createdAt" | "lastSeen" | "version" | "claude" | "revoked">): { companion: Companion; token: string } {
    const token = `cpc_${randomBytes(32).toString("base64url")}`;
    const companion: Companion = { ...c, id: randomBytes(8).toString("hex"), tokenHash: hashToken(token), createdAt: new Date().toISOString(), lastSeen: null, version: null, claude: null, revoked: false };
    this.s.companions[companion.id] = companion;
    this.save();
    return { companion, token };
  }

  companionByToken(token: string): Companion | null {
    const h = Buffer.from(hashToken(token), "hex");
    for (const c of Object.values(this.s.companions)) {
      if (c.revoked) continue;
      const k = Buffer.from(c.tokenHash, "hex");
      if (k.length === h.length && timingSafeEqual(k, h)) return c;
    }
    return null;
  }

  companions(): Companion[] {
    return Object.values(this.s.companions);
  }

  touchCompanion(c: Companion, patch: Partial<Companion>): void {
    Object.assign(c, patch, { lastSeen: new Date().toISOString() });
    this.save();
  }

  jobs(): Job[] {
    return Object.values(this.s.jobs);
  }
  job(id: string): Job | null {
    return this.s.jobs[id] ?? null;
  }
  addJob(j: Job): void {
    this.s.jobs[j.id] = j;
    this.save();
  }
  update(j: Job, patch: Partial<Job>): Job {
    Object.assign(j, patch, { updatedAt: new Date().toISOString() });
    this.save();
    return j;
  }

  policy(repo: string): RepoPolicy | null {
    return this.s.repoPolicies[repo.toLowerCase()] ?? null;
  }
  setPolicy(repo: string, p: RepoPolicy): void {
    this.s.repoPolicies[repo.toLowerCase()] = p;
    this.save();
  }

  // ---------------------------------------------------------------- onboarding & cloud

  user(id: number): User | null {
    return this.s.users[String(id)] ?? null;
  }
  putUser(u: User): void {
    this.s.users[String(u.id)] = { ...u, updatedAt: new Date().toISOString() };
    this.save();
  }

  /** Sessions are looked up by the hash of the cookie value; the value itself is never stored. */
  createSession(): { id: string; session: Session } {
    const id = randomBytes(32).toString("base64url");
    const session: Session = { userId: null, csrf: randomBytes(24).toString("base64url"), createdAt: new Date().toISOString(), expiresAt: Date.now() + 14 * 86_400_000 };
    this.s.sessions[hashToken(id)] = session;
    for (const [k, v] of Object.entries(this.s.sessions)) if (v.expiresAt < Date.now()) delete this.s.sessions[k];
    this.save();
    return { id, session };
  }
  session(id: string): Session | null {
    const s = this.s.sessions[hashToken(id)];
    return s && s.expiresAt > Date.now() ? s : null;
  }
  updateSession(id: string, patch: Partial<Session>): void {
    const s = this.s.sessions[hashToken(id)];
    if (!s) return;
    Object.assign(s, patch);
    for (const k of Object.keys(patch) as Array<keyof Session>) if (patch[k] === undefined) delete s[k];
    this.save();
  }
  deleteSession(id: string): void {
    delete this.s.sessions[hashToken(id)];
    this.save();
  }

  connections(): Connection[] {
    return Object.values(this.s.connections);
  }
  connection(id: string): Connection | null {
    return this.s.connections[id] ?? null;
  }
  putConnection(c: Connection): void {
    this.s.connections[c.id] = { ...c, updatedAt: new Date().toISOString() };
    this.save();
  }
  deleteConnection(id: string): void {
    delete this.s.connections[id];
    for (const p of Object.values(this.s.repoPolicies)) if (p.cloud?.connectionId === id) p.cloud.connectionId = null;
    this.save();
  }
  setCloud(repo: string, cloud: CloudRepo | undefined, fallback: RepairPolicy): void {
    const prev = this.s.repoPolicies[repo.toLowerCase()];
    const next: RepoPolicy = { repair: prev?.repair ?? fallback, ...(cloud ? { cloud } : {}) };
    this.s.repoPolicies[repo.toLowerCase()] = next;
    this.save();
  }
}

export function isActive(j: Job): boolean {
  return j.status === "queued" || j.status === "leased" || j.status === "awaiting-approval";
}
