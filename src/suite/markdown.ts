import type { Classification } from "../report/types.ts";
import { cell } from "../report/markdown.ts";
import { AREA_TITLES, OPTIONAL_AREAS, type CommandClassification, type CoverageStatus, type Finding, type SuiteReport } from "./types.ts";

export const SUITE_COMMENT_MARKER = "<!-- crashpad-report -->";

const LABEL: Record<Classification, string> = {
  pass: "✅ pass",
  regression: "❌ regression",
  "changed-result": "❌ changed result",
  "failed-assertion": "❌ failed assertion",
  "baseline-failure": "⚠️ existing baseline failure",
  "invalid-fixture": "⚠️ invalid check",
  inconclusive: "⚠️ inconclusive",
  skipped: "⏭️ skipped",
  removed: "❌ removed (needs review)",
  retired: "ℹ️ retired",
};

const ORDER: Classification[] = ["regression", "changed-result", "failed-assertion", "removed", "baseline-failure", "invalid-fixture", "inconclusive", "skipped", "retired", "pass"];

const CMD: Record<CommandClassification, string> = {
  pass: "✅ passes",
  broken: "❌ broken by this change",
  "failing-at-baseline": "⚠️ already failing at the baseline",
  fixed: "✅ fixed",
  undecided: "⚠️ not decided",
};

const COVERAGE: Record<CoverageStatus, string> = {
  complete: "✅ complete",
  partial: "◐ partial",
  "not-applicable": "— not applicable",
  "not-configured": "○ not configured",
  unavailable: "⚠️ unavailable",
};

function where(f: Finding): string {
  const parts: string[] = [];
  if (f.subject.file) parts.push(`\`${f.subject.file}${f.subject.line ? `:${f.subject.line}` : ""}\``);
  if (f.subject.operation && !f.subject.operation.startsWith(f.id.split(":").slice(1).join(":"))) parts.push(`\`${cell(f.subject.operation)}\``);
  return parts.join(" ") || "—";
}

function fence(s: string): string {
  return "```\n" + s.replace(/```/g, "ˋˋˋ").slice(0, 3000) + "\n```";
}

export function renderSuiteMarkdown(r: SuiteReport, opts: { title?: string; maxDetails?: number } = {}): string {
  const icon = r.exitCode === 0 ? "✅" : r.exitCode === 1 ? "❌" : "⚠️";
  const out: string[] = [];
  out.push(`## ${opts.title ?? "Crashpad check"}`, "");
  out.push(`${icon} **Crashpad: ${r.headline}** (exit ${r.exitCode})`, "");
  const pc = r.projectCommands;
  if (pc && (pc.results.length || pc.missing.length)) out.push(`Project commands (the project's own build/typecheck/test scripts, reported separately; they are not Crashpad checks): ${pc.headline}.`, "");
  const baseRef = /^[0-9a-f]{40}$/.test(r.base.ref) ? `\`${r.base.commit.slice(0, 12)}\`` : `\`${r.base.ref}\` (${r.base.commit.slice(0, 12)})`;
  out.push(`Baseline ${baseRef} → candidate ${r.candidate.label}${r.candidate.commit ? ` (${r.candidate.commit.slice(0, 12)})` : ""}. Configuration: ${r.configSources.length ? r.configSources.join(" + ") : "none"}.`, "");
  if (r.problems.length) {
    out.push("### Could not complete", "");
    for (const p of r.problems) out.push(`- **${p.kind}**: ${p.message}`);
    out.push("");
  }
  out.push("### Coverage", "", "| Area | Status | What ran | Not covered |", "|---|---|---|---|");
  // One line per item: command output belongs in the details, not in a table cell.
  const firstLine = (xs: string[]) => xs.map((x) => x.split("\n")[0]!.trim());
  for (const c of r.coverage) out.push(`| ${AREA_TITLES[c.area]} | ${c.status === "not-configured" && OPTIONAL_AREAS.has(c.area) ? "○ optional, not set up" : COVERAGE[c.status]} | ${cell(firstLine(c.ran).join("; ")) || "—"} | ${cell(firstLine(c.missing).join("; ")) || "—"} |`);
  out.push("");
  if (!r.complete) out.push("_Coverage is partial: areas marked partial, not configured, or unavailable were not fully verified. They are not counted as passing._", "");
  else if (r.coverage.some((c) => c.status === "not-configured" && OPTIONAL_AREAS.has(c.area))) out.push("_API contracts, permissions and workflows are optional checks; areas marked “optional, not set up” were not checked and are not counted as passing._", "");
  if (pc && (pc.results.length || pc.missing.length)) {
    out.push("### Project commands", "", "_The project's own scripts, run on both versions. A result here is about the build or the tests; it does not show database, API, permission, or workflow behavior._", "");
    if (pc.results.length) {
      out.push("| Command | Result | Baseline | Candidate |", "|---|---|---|---|");
      for (const c of pc.results) out.push(`| \`${cell(c.command)}\` (${c.role}) | ${CMD[c.classification]} | ${cell(c.baseline.summary)} | ${cell(c.candidate.summary)} |`);
      out.push("");
      for (const c of pc.results.filter((x) => x.classification !== "pass" && x.classification !== "fixed")) {
        out.push(`**\`${cell(c.command)}\`**: ${c.message}`, "");
        for (const [side, o] of [["candidate", c.candidate], ["baseline", c.baseline]] as const) if (o.output) out.push(`<details><summary>${side}: output (last lines)</summary>`, "", fence(o.output), "</details>", "");
      }
    }
    for (const m of pc.missing) out.push(`- not run: ${m}`);
    if (pc.missing.length) out.push("");
  }
  const sorted = [...r.findings].sort((a, b) => ORDER.indexOf(a.classification) - ORDER.indexOf(b.classification));
  const notPass = sorted.filter((f) => f.classification !== "pass");
  if (notPass.length) {
    out.push("### Findings", "", "| Area | Check | Result | Baseline | Candidate | Where |", "|---|---|---|---|---|---|");
    for (const f of notPass) out.push(`| ${AREA_TITLES[f.area]} | \`${cell(f.id)}\` | ${LABEL[f.classification]} | ${cell(f.baseline.summary)} | ${cell(f.candidate.summary)} | ${where(f)} |`);
    out.push("");
    out.push("### Details", "");
    const max = opts.maxDetails ?? 25;
    for (const f of notPass.slice(0, max)) {
      out.push(`#### ${LABEL[f.classification].split(" ")[0]} \`${f.id}\`: ${cell(f.title)}`, "");
      out.push(f.message, "");
      for (const e of f.evidence.slice(0, 8)) out.push(`<details><summary>${e.side ? `${e.side}: ` : ""}${cell(e.label)}</summary>`, "", fence(e.detail), "</details>", "");
      if (f.reproduce) out.push(`Reproduce: ${f.reproduce}`, "");
    }
    if (notPass.length > max) out.push(`…and ${notPass.length - max} more; see the JSON report.`, "");
  }
  const db = r.database;
  if (db?.queries) {
    const q = db.queries.coverage;
    out.push("### Application queries", "");
    out.push(`| Found in source | Compared on both databases | Same | Different | New, ran on migrated only | Didn't run at baseline | Inconclusive | Not tested (unsupported) |`, "|---|---|---|---|---|---|---|---|");
    out.push(`| ${q.found} | ${q.compared ?? q.tested} | ${q.same} | ${q.regressions + q.changed} | ${q.runsOnMigrated ?? 0} | ${q.couldNotRunAtBaseline} | ${q.inconclusive} | ${q.unsupported} |`, "");
    if (q.clients.length) out.push(`Database clients recognized: ${q.clients.map((c) => `\`${cell(c)}\``).join(", ")}.`, "");
    const pz = db.queries.prisma;
    if (!pz && db.queries.prismaNotice) out.push(`**Prisma model calls:** ${db.queries.prismaNotice}`, "");
    if (q.resultOnly) out.push(`${q.resultOnly} of the queries counted as the same ${q.resultOnly === 1 ? "is a write" : "are writes"} compared on the result only; what ${q.resultOnly === 1 ? "it" : "they"} stored wasn't compared (see the notes).`, "");
    for (const inc of pz?.baselineIncompatibilities ?? []) {
      const where = inc.declaredAt ? ` (declared at \`${inc.declaredAt.file}:${inc.declaredAt.line}\`: \`${cell(inc.declaredAt.text)}\`)` : "";
      const eg = inc.examples[0] ? `, for example \`${inc.examples[0].at}\`: \`${cell(inc.examples[0].sql.slice(0, 160))}\`` : "";
      out.push(`**Schema and migrations disagree at the baseline:** the client generated from the baseline schema expects ${inc.kind === "missing-column" ? "column" : "table"} \`${inc.object}\`${where}, which the database built from the baseline migrations doesn't have. ${inc.calls} call(s) couldn't run because of it${eg}. This isn't a change made by the candidate, and this run doesn't show whether a deployed database has ${inc.kind === "missing-column" ? "the column" : "the table"}.`, "");
    }
    if (pz) {
      const side = pz.baseline.problem ? `weren't run: ${pz.baseline.problem}` : `ran through Prisma ${pz.baseline.version}'s own engine (version from ${pz.baseline.versionFrom}), with a client generated from \`${pz.baseline.schemaPath}\` at the baseline${pz.candidate && !pz.candidate.problem ? " (calls new in this change: from the candidate schema)" : ""}`;
      out.push(`**Prisma model calls:** ${pz.found} call site(s) found, ${pz.extracted} reconstructed from source, ${pz.ran} run${pz.variants ? ` (${pz.variants.calls} of them are argument variants of ${pz.variants.sites} call site(s) that choose between query parts at runtime; each variant is a query the application can send)` : ""}. They ${side}.`, "");
      if (pz.ran) {
        const n = (k: string) => pz.inputSources[k] ?? 0;
        out.push(`**Synthetic inputs:** ${pz.withChosenInputs} of the ${pz.ran} calls run used values Crashpad chose for runtime inputs (${n("sampled-from-data")} sampled from the generated data, ${n("generated")} generated, ${n("default")} fixed defaults for take/skip/sort/increments; ${n("literal")} values came from the source). A call that behaves the same is evidence for those inputs, not for every value the application sends.`, "");
      }
    }
    if (db.queries.unsupported.length) {
      out.push(`<details><summary>${db.queries.unsupported.length} quer(ies) found but not tested</summary>`, "", "| Where | Recognized as | Why not tested |", "|---|---|---|");
      for (const u of db.queries.unsupported.slice(0, 40)) out.push(`| \`${u.origin.path}:${u.origin.line}\` | ${u.via} | ${cell(u.reason)} |`);
      out.push("", "</details>", "");
    }
    const untested = db.queries.findings.filter((f) => f.status === "could-not-run-at-baseline");
    if (untested.length) {
      out.push(`<details><summary>${untested.length} quer(ies) that didn't run on the baseline database with synthetic inputs</summary>`, "");
      for (const f of untested.slice(0, 20)) out.push(`- \`${f.origin.path}:${f.origin.line}\`: ${cell(f.message)}`);
      out.push("", "</details>", "");
    }
    if (db.queries.excluded.length) {
      out.push(`<details><summary>${db.queries.excluded.length} file(s) or folder(s) excluded from discovery</summary>`, "");
      for (const e of db.queries.excluded.slice(0, 40)) out.push(`- \`${cell(e.path)}\`: ${cell(e.reason)}`);
      out.push("", "</details>", "");
    }
    out.push(...db.queries.limits.map((l) => `_${l}_`), "");
  }
  if (db?.effects) {
    const e = db.effects.observed;
    const lines: string[] = [];
    for (const t of e.tablesRemoved) lines.push(`table ${t.table} removed (${t.rows} row(s) lost)`);
    for (const c of e.columnsRemoved) lines.push(`column ${c.table}.${c.column} (${c.type}) removed: ${c.nonNullValuesLost} non-null value(s) lost`);
    for (const c of e.typeChanges) lines.push(`${c.table}.${c.column} changed type from ${c.from} to ${c.to}`);
    for (const c of e.valuesChanged) lines.push(`${c.table}.${c.column}: ${c.rowsChanged} of ${c.rowsCompared} row(s) changed value`);
    for (const c of e.rowCountChanges) lines.push(`${c.table}: ${c.before} → ${c.after} row(s)`);
    for (const t of e.tablesRewritten) lines.push(`${t} was rewritten (new storage file)`);
    for (const t of e.tablesAdded) lines.push(`table ${t} added`);
    for (const c of e.columnsAdded) lines.push(`column ${c.table}.${c.column} (${c.type}) added`);
    const strong = e.locks.filter((l) => l.mode === "AccessExclusiveLock" || l.mode === "ShareLock" || l.mode === "ShareRowExclusiveLock" || l.mode === "ExclusiveLock");
    out.push("### Migration effects (observed in the disposable database)", "");
    if (lines.length) for (const l of lines) out.push(`- ${cell(l)}`);
    else out.push("- no change to existing tables, columns or values was observed");
    if (strong.length) out.push(`- locks observed: ${[...new Set(strong.map((l) => `${l.mode} on ${l.relation} (${l.migration})`))].map(cell).join("; ")}`);
    if (e.durations.length) out.push(`- duration: ${e.durations.map((d) => `${d.migration} ${d.ms} ms`).join(", ")}`);
    out.push("");
    if (db.effects.static.length) {
      out.push("Statement warnings (from the SQL itself, not observed):", "");
      for (const w of db.effects.static) out.push(`- \`${w.migration}:${w.line}\`: ${cell(w.warning)}`);
      out.push("");
    }
    out.push(...db.effects.notes.map((n) => `_${n}_`), "");
  }
  if (db?.data) {
    const d = db.data;
    out.push(`<details><summary>Synthetic data: ${d.rowsInserted} row(s) generated in ${d.tables.length} table(s) before cloning</summary>`, "", "| Table | Existing rows | Generated | Problems |", "|---|---|---|---|");
    for (const t of d.tables) out.push(`| \`${t.table}\` | ${t.existing} | ${t.inserted} of ${t.attempted} | ${cell([...t.failures, ...t.unsupportedColumns.map((c) => `no generator for ${c}`)].join("; ")) || "—"} |`);
    for (const sk of d.skipped) out.push(`| \`${sk.table}\` | — | skipped | ${cell(sk.reason)} |`);
    out.push("", "</details>", "");
  }
  const passing = sorted.filter((f) => f.classification === "pass");
  if (passing.length) {
    out.push(`<details><summary>${passing.length} passing check(s)</summary>`, "", "| Area | Check | Candidate |", "|---|---|---|");
    for (const f of passing) out.push(`| ${AREA_TITLES[f.area]} | \`${cell(f.id)}\` | ${cell(f.candidate.summary)} |`);
    out.push("", "</details>", "");
  }
  out.push(`<sub>crashpad ${r.tool.version} · ${r.schemaVersion} · ${Math.round(r.durationMs / 100) / 10}s</sub>`, "");
  return out.join("\n");
}
