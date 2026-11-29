import { git } from "../git.ts";
import { FsSource, GitSource } from "../source.ts";
import type { SuiteConfig } from "../suite/config.ts";
import { runSuite, type Discoverer, type StoredHttp } from "../suite/runner.ts";
import type { ConfigLayer } from "../suite/config.ts";
import type { SuiteReport } from "../suite/types.ts";
import { ACTIONABLE } from "../report/types.ts";
import { commandsOk } from "./app-tests.ts";
import { verifiedAgainst } from "./loop.ts";
import { violations, Workspace, type Violation } from "./workspace.ts";

/**
 * Independent verification of a change proposed OUTSIDE Crashpad's own repair loop
 * (a Claude cloud task that pushed a commit). The same rules as a local repair:
 * - the original failure is reproduced first, at the exact failing commit;
 * - the proposal may not touch protected paths (tests, check manifests, Crashpad
 *   configuration, existing migrations, CI, package.json scripts) — such a proposal is
 *   rejected outright, not partially reverted, because it was not made by Crashpad;
 * - the proposal is verified against the ORIGINAL expectations of the failing commit,
 *   and the project's own build/test commands must pass (or have failed already at the
 *   baseline).
 * What the proposer says about its change is never evidence.
 */

export interface ProposalOptions {
  repoRoot: string;
  projectDir: string;
  base: { ref: string; commit: string };
  /** The exact failing commit the proposal must build on. */
  failing: { label: string; commit: string };
  /** The proposed commit (descendant of `failing`). */
  proposal: string;
  databaseUrl: string;
  settings?: ConfigLayer;
  storedHttp?: StoredHttp;
  discover: Discoverer | false;
  deadlineMs?: number;
  signal?: AbortSignal;
  log?: (m: string) => void;
}

export interface ProposalVerdict {
  verified: boolean;
  /** 0 verified, 1 rejected (still broken or protected edits), 2 could not decide. */
  exitCode: 0 | 1 | 2;
  reason: string;
  changedFiles: string[];
  violations: Violation[];
  original: SuiteReport;
  verification: SuiteReport | null;
}

export async function verifyProposal(o: ProposalOptions): Promise<ProposalVerdict> {
  const log = o.log ?? (() => {});
  const baseSource = new GitSource(o.repoRoot, o.base.commit, `git ${o.base.ref}`);
  const origSource = new GitSource(o.repoRoot, o.failing.commit, `git ${o.failing.label}`);
  const suite = (label: string, source: FsSource | GitSource, code: { root: string; commit: string | null }) =>
    runSuite({
      repoRoot: o.repoRoot,
      projectDir: o.projectDir,
      base: { ref: o.base.ref, commit: o.base.commit, source: baseSource },
      candidate: { label, commit: o.failing.commit, source, code },
      // The failing commit's expectations, whatever the proposal changed.
      expectations: origSource,
      databaseUrl: o.databaseUrl,
      ...(o.settings ? { settings: o.settings } : {}),
      ...(o.storedHttp ? { storedHttp: o.storedHttp } : {}),
      discover: o.discover,
      ...(o.deadlineMs ? { deadlineMs: o.deadlineMs } : {}),
      ...(o.signal ? { signal: o.signal } : {}),
      log,
    });

  log("reproducing the original failure");
  const orig = await suite(o.failing.label, origSource, { root: o.repoRoot, commit: o.failing.commit });
  const done = (v: Omit<ProposalVerdict, "original">): ProposalVerdict => ({ ...v, original: orig.report });
  if (orig.report.problems.length) return done({ verified: false, exitCode: 2, reason: `the original run could not complete: ${orig.report.problems[0]!.message}`, changedFiles: [], violations: [], verification: null });
  const reproducible = orig.report.exitCode !== 0 && (orig.report.findings.some((f) => ACTIONABLE.has(f.classification)) || orig.report.projectCommands.results.some((c) => c.classification === "broken"));
  if (!reproducible) return done({ verified: false, exitCode: 2, reason: `the original failure did not reproduce (${orig.report.headline}); nothing to verify a repair against`, changedFiles: [], violations: [], verification: null });

  const ws = await Workspace.create(o.repoRoot, o.failing.commit);
  try {
    // The proposal's exact tree, compared with the failing commit.
    await git(ws.dir, ["read-tree", "--reset", "-u", o.proposal]);
    const changes = await ws.changes();
    const changedFiles = changes.map((c) => c.path);
    if (!changes.length) return done({ verified: false, exitCode: 1, reason: "the proposal does not change any file", changedFiles, violations: [], verification: null });
    const bad = await violations(ws, { repoRoot: o.repoRoot, commit: o.failing.commit, projectDir: o.projectDir, config: orig.candidateConfig as SuiteConfig });
    if (bad.length) return done({ verified: false, exitCode: 1, reason: `the proposal changes protected files: ${bad.slice(0, 5).map((v) => `${v.path} (${v.reason})`).join("; ")}`, changedFiles, violations: bad, verification: null });

    log("verifying the proposal independently");
    const v = await suite(`${o.failing.label} + proposed repair`, new FsSource(ws.dir, "proposed repair"), { root: ws.dir, commit: null });
    if (v.report.base.commit !== o.base.commit) throw new Error("internal: verification used a different baseline");
    const judged = verifiedAgainst(orig.report, v.report);
    const testsOk = commandsOk(v.report);
    if (judged.ok && testsOk) return done({ verified: true, exitCode: 0, reason: `verified against the original expectations: ${judged.reason}; the project's commands pass`, changedFiles, violations: [], verification: v.report });
    const undecided = v.report.problems.length > 0;
    return done({ verified: false, exitCode: undecided ? 2 : 1, reason: !judged.ok ? judged.reason : "the project's build or test commands fail with the proposal", changedFiles, violations: [], verification: v.report });
  } finally {
    await ws.dispose();
  }
}
