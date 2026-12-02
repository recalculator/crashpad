/**
 * Evaluate the predeclared acceptance criteria of a release evaluation from its reports.
 *
 *   node scripts/eval/acceptance.ts <protocol.json> [--attempt N ...]
 *
 * Several --attempt values are read in order; for each case, the last attempt that produced
 * a report counts (infrastructure reruns), and every attempt is listed. Flags in unchanged or
 * additive cases must be classified in <out>/classification.json ({ "<repo>/<case>/<file:line>":
 * "false-positive" | "intended-effect" | "deploy-window" | "confirmed-bug" | "unresolved" });
 * an unclassified flag fails C3.
 */
import fs from "node:fs";
import path from "node:path";
import { insertsInto, usesColumn } from "./sql-match.ts";

const args = process.argv.slice(2);
const protoPath = path.resolve(args[0]!);
const proto = JSON.parse(fs.readFileSync(protoPath, "utf8")) as { out: string; repositories: { repository: string }[]; acceptance: { coverageMinCompared: number; coverageMinShare: number; fidelityMinSample: number; detectionMinTested: number } };
const attempts = args.flatMap((a, i) => (a === "--attempt" ? [Number(args[i + 1])] : []));
// --matcher v2: score targeted breaks with scripts/eval/sql-match.ts (aliases, unqualified INSERT/UPDATE columns).
// Post-hoc, written to acceptance-matcher-v2.json; the default output (acceptance.json) is the predeclared check.
const matcherV2 = args.includes("--matcher") && args[args.indexOf("--matcher") + 1] === "v2";
const root = path.resolve(path.dirname(protoPath), "../../..", proto.out);
const read = (p: string) => (fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, "utf8")) : null);
const classification = (read(path.join(root, "classification.json")) ?? {}) as Record<string, string>;
const A = proto.acceptance;

type Finding = { via: string; question: string; status: string; sql: string; origin: { path: string; line: number }; message: string };
const caseReport = (slug: string, kind: string): { report: any; attempt: number; marker: string | null } | null => {
  let found: { report: any; attempt: number; marker: string | null } | null = null;
  for (const a of attempts.length ? attempts : [1]) {
    const dir = path.join(root, `attempt-${a}`, slug, kind);
    if (!fs.existsSync(dir)) continue;
    const marker = ["UNTESTED.txt", "TIMED-OUT.txt", "NOT-RUN.txt", "harness-error.txt"].find((m) => fs.existsSync(path.join(dir, m))) ?? null;
    const report = read(path.join(dir, "report.json"));
    if (report || marker) found = { report, attempt: a, marker: marker && !report ? marker : null };
  }
  return found;
};

const perRepo: Record<string, unknown>[] = [];
let coverageHits = 0;
let fidelityOk = true;
const fidelityNotes: string[] = [];
const unclassified: string[] = [];
let falsePositives = 0;
let testedBreaks = 0;
let detectionOk = true;
const detectionNotes: string[] = [];
let visibilityOk = true;
const visibilityNotes: string[] = [];

for (const { repository } of proto.repositories) {
  const slug = repository.replace("/", "__");
  const u = caseReport(slug, "unchanged");
  const q = u?.report?.report?.queries;
  const pf: Finding[] = (q?.findings ?? []).filter((f: Finding) => f.via === "prisma-model");
  const compared = pf.filter((f) => f.question === "baseline-query-on-migrated-schema" && ["same", "regression", "changed-result"].includes(f.status)).length;
  if (compared >= A.coverageMinCompared) coverageHits++;
  // C5: a target with nothing compared must say why.
  const cfg = (() => {
    for (const a of (attempts.length ? attempts : [1]).slice().reverse()) {
      const c = read(path.join(root, `attempt-${a}`, slug, "config.json"));
      if (c) return c;
    }
    return null;
  })();
  if (compared === 0) {
    const reasons = [cfg?.targetProblem, q?.prisma?.baseline?.problem, q?.prismaNotice, q?.coverage?.stoppedEarly ? `discovery stopped early: ${q.coverage.stoppedEarly}` : null, (q?.unsupported ?? []).filter((x: { via: string }) => x.via === "prisma-model").length ? `${(q?.unsupported ?? []).filter((x: { via: string }) => x.via === "prisma-model").length} calls listed as not run, each with a reason` : null, u?.marker ? `unchanged case ${u.marker}` : null, u?.report?.headline && u.report.exitCode === 2 ? u.report.headline : null].filter(Boolean);
    if (!reasons.length) {
      visibilityOk = false;
      visibilityNotes.push(`${repository}: nothing compared and no reason recorded`);
    } else visibilityNotes.push(`${repository}: nothing compared; ${reasons.join("; ")}`);
  }
  // C2: fidelity on every target that compared calls.
  const fid = q?.prisma?.fidelity;
  if (compared > 0) {
    const need = Math.min(A.fidelityMinSample, compared);
    if (!fid || fid.notComparable) {
      fidelityOk = false;
      fidelityNotes.push(`${repository}: fidelity not run (${fid?.notComparable ?? "no fidelity report"})`);
    } else {
      if (fid.mismatches.length) {
        fidelityOk = false;
        fidelityNotes.push(`${repository}: ${fid.mismatches.length} mismatch(es)`);
      }
      if (fid.compared < need) {
        fidelityOk = false;
        fidelityNotes.push(`${repository}: ${fid.compared} sampled calls compared, fewer than ${need}`);
      }
      if (fid.gaps?.length) fidelityNotes.push(`${repository}: ${fid.gaps.length} sampled call(s) not compared (listed in the report)`);
    }
  }
  // C3: flags in unchanged and additive.
  const flagsIn = (kind: string) => {
    const r = caseReport(slug, kind);
    return ((r?.report?.report?.queries?.findings ?? []) as Finding[]).filter((f) => f.via === "prisma-model" && (f.status === "regression" || f.status === "changed-result")).map((f) => `${repository}/${kind}/${f.origin.path}:${f.origin.line}`);
  };
  for (const key of [...flagsIn("unchanged"), ...flagsIn("additive")]) {
    const c = classification[key];
    if (!c) unclassified.push(key);
    else if (c === "false-positive") falsePositives++;
  }
  // C4: targeted breaks where they were tested.
  const renameCase = caseReport(slug, "breaking-rename");
  const requiredCase = caseReport(slug, "breaking-required");
  const det: Record<string, unknown> = {};
  for (const [kind, rc] of [["breaking-rename", renameCase], ["breaking-required", requiredCase]] as const) {
    if (!rc) {
      det[kind] = "not present";
      continue;
    }
    if (rc.marker) {
      det[kind] = rc.marker === "UNTESTED.txt" ? "untested" : rc.marker;
      continue;
    }
    const def = read(path.join(root, `attempt-${rc.attempt}`, slug, kind, "case.json"));
    const fs2: Finding[] = (rc.report?.report?.queries?.findings ?? []).filter((f: Finding) => f.via === "prisma-model" && f.question === "baseline-query-on-migrated-schema");
    const target = def?.synthetic ?? {};
    const affectedOf = matcherV2
      ? (f: Finding) => (kind === "breaking-rename" ? usesColumn(f.sql, target.table, target.column) : insertsInto(f.sql, target.table))
      : (f: Finding) => (kind === "breaking-rename" ? new RegExp(`"[^"]+"\\."${target.table}"\\."${target.column}"`).test(f.sql) : new RegExp(`INSERT INTO "[^"]+"\\."${target.table}"`).test(f.sql));
    const affected = fs2.filter((f) => affectedOf(f) && f.status !== "could-not-run-at-baseline" && !(f.status === "inconclusive"));
    const flagged = fs2.filter((f) => f.status === "regression" || f.status === "changed-result");
    const caught = affected.filter((f) => f.status === "regression" || f.status === "changed-result").length;
    const outside = flagged.filter((f) => !affectedOf(f)).length;
    if (!affected.length) {
      det[kind] = "untested (no affected call ran)";
      continue;
    }
    testedBreaks++;
    det[kind] = `${caught} of ${affected.length} affected calls flagged, ${outside} outside`;
    if (caught !== affected.length || outside) {
      detectionOk = false;
      detectionNotes.push(`${repository} ${kind}: ${caught}/${affected.length} caught, ${outside} outside`);
    }
  }
  perRepo.push({ repository, compared, unchangedAttempt: u?.attempt ?? null, unchangedMarker: u?.marker ?? null, fidelity: fid ? { sampled: fid.sampled, compared: fid.compared, matches: fid.matches, mismatches: fid.mismatches.length, gaps: fid.gaps?.length ?? 0 } : null, detection: det });
}

const n = proto.repositories.length;
const needCoverage = Math.ceil(A.coverageMinShare * n);
const criteria = {
  C1_coverage: { pass: coverageHits >= needCoverage, detail: `${coverageHits} of ${n} selected targets compared at least ${A.coverageMinCompared} calls in the unchanged case (needed: ${needCoverage})` },
  C2_fidelity: { pass: fidelityOk && coverageHits > 0, detail: fidelityNotes.join("; ") || "every target that compared calls: sampled calls all match the project's own client" },
  C3_no_false_positives: { pass: falsePositives === 0 && unclassified.length === 0, detail: `${falsePositives} false positive(s) in unchanged/additive cases; ${unclassified.length} flag(s) not classified${unclassified.length ? `: ${unclassified.slice(0, 10).join(", ")}` : ""}` },
  C4_detection: { pass: detectionOk && testedBreaks >= A.detectionMinTested, detail: `${testedBreaks} targeted break(s) tested (needed: ${A.detectionMinTested})${detectionNotes.length ? `; ${detectionNotes.join("; ")}` : "; every tested break caught exactly its affected calls"}` },
  C5_visibility: { pass: visibilityOk, detail: visibilityNotes.join("; ") || "every target compared calls" },
};
const out = { ...(matcherV2 ? { note: "POST-HOC: targeted breaks scored with scripts/eval/sql-match.ts after the evaluation. The predeclared result is acceptance.json." } : {}), attempts: attempts.length ? attempts : [1], criteria, pass: Object.values(criteria).every((c) => c.pass), perRepo };
fs.writeFileSync(path.join(root, matcherV2 ? "acceptance-matcher-v2.json" : "acceptance.json"), `${JSON.stringify(out, null, 2)}\n`);
console.log(JSON.stringify(out, null, 2));
