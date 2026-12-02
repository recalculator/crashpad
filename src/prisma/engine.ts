import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { PgServer } from "../db/postgres.ts";
import type { DiffOptions, ParamUsed, QueryFinding, QueryStatus, SideRun } from "../queries/differential.ts";
import type { PrismaCall, PrismaSetup, QueryDiscovery, UnsupportedQuery } from "../queries/types.ts";
import type { Source } from "../source.ts";
import { projectLibraryVersions } from "../queries/modules.ts";
import { clientGeneratorCount, prepareSchema, prismaFiles as prismaFilesOf, prismaVersionProblem, schemaForCall } from "./project.ts";
import { ensureToolchain, generateClient, toolchainEnv } from "./toolchain.ts";

/**
 * Prisma model calls, run through Prisma's own engine.
 *
 * Question 1 (backward compatibility) uses a Prisma Client generated from the BASELINE schema,
 * at the version the baseline lockfile resolves, on both databases: exactly what runs when a
 * migration deploys before the application change. Question 2 uses a client generated from
 * the CANDIDATE schema, on the migrated database only, for calls that are new in the candidate.
 */

export interface PrismaSideInfo {
  version: string | null;
  versionFrom: string | null;
  schemaPath: string | null;
  schemaNotes: string[];
  /** Why this side's calls couldn't run at all (version, schema, install, generate). */
  problem: string | null;
}

export interface PrismaSummary {
  /** Model call sites found (baseline sites + candidate-only sites). */
  found: number;
  /** Of those, sites whose arguments were reconstructed. */
  extracted: number;
  /** Calls run as one of several argument variants (runtime choices between query parts), and how many sites they come from. */
  variants?: { calls: number; sites: number };
  /** Sites Prisma's engine ran (a finding exists for each). */
  ran: number;
  /** Findings that used at least one value Crashpad chose for a runtime input. */
  withChosenInputs: number;
  /** How runtime inputs were chosen, counted over all findings. */
  inputSources: Record<string, number>;
  /** The schema most baseline calls used. */
  baseline: PrismaSideInfo;
  candidate: PrismaSideInfo | null;
  /** Further schemas in a repository with several. */
  otherSchemas?: PrismaSideInfo[];
  /**
   * The baseline schema and migrations disagree: the client generated from the baseline schema expects these columns
   * or tables, which the baseline database built from the migrations lacks. Separate from candidate regressions; says
   * nothing about a deployed database.
   */
  baselineIncompatibilities?: { kind: "missing-column" | "missing-table"; object: string; calls: number; declaredAt: { file: string; line: number; text: string } | null; examples: { at: string; sql: string }[] }[];
  /** Validation only (CRASHPAD_PRISMA_FIDELITY): SQL from Crashpad's client vs a client generated with the project's own generator block. */
  fidelity?: FidelityReport;
}

/** Validation only: Crashpad's client against the project's own generated client, same inputs, same database. */
export interface FidelityReport {
  /** The project's generator and how its client was loaded. */
  reference?: string;
  sampled: number;
  /** Calls both clients ran successfully (so SQL, parameters, results and stored data could be compared). */
  compared: number;
  /** Calls where everything compared matched. */
  matches: number;
  byDimension?: { sql: number; params: number; result: number; state: { compared: number; matches: number } };
  byCategory?: Record<string, { sampled: number; compared: number; matches: number }>;
  mismatches: { id: string; categories?: string[]; what: string[]; crashpad: string[]; project: string[] }[];
  /** Sampled calls that couldn't be compared, with why (an error on either side, a status difference). */
  gaps?: { id: string; why: string }[];
  notComparable?: string;
}

export interface PrismaRunResult {
  findings: QueryFinding[];
  /** Calls that reached Crashpad's runner but couldn't be run as written, with the reason. */
  unsupported: UnsupportedQuery[];
  summary: PrismaSummary;
}

export interface PrismaRunInput {
  server: PgServer;
  baseDb: string;
  candDb: string;
  base: { source: Source; discovery: QueryDiscovery };
  candidate: { source: Source; discovery: QueryDiscovery };
  options: DiffOptions;
  log?: (msg: string) => void;
}

interface Used { n: number; expr: string; at: string; value: string | null; source: "sampled-from-data" | "generated" | "literal" | "default"; basis: string }
export interface Run {
  status: "ok" | "error" | "timeout" | "truncated" | "invalid" | "not-run";
  result?: unknown;
  error?: { code: string | null; name: string; message: string };
  sql: string[];
  params?: string[];
  failedStatement?: string;
  databaseError?: string;
  state?: Record<string, string[]>;
  stateSkipped?: string;
  captureIncomplete?: string;
  durationMs: number;
}
export type Outcome = { id: string; status: "unsupported"; reason: string } | { id: string; status: "ran"; inputs: Used[]; notes: string[]; b1?: Run; c1: Run; b2?: Run };

function exactVersion(setup: PrismaSetup | undefined): { version: string; from: string } | { problem: string } {
  const vs = setup?.versions ?? [];
  const resolved = vs.filter((v) => v.resolved);
  const distinct = [...new Set(resolved.map((v) => v.version))];
  if (distinct.length === 1) return { version: distinct[0]!, from: resolved[0]!.from };
  if (distinct.length > 1) return { problem: `the lockfiles resolve several @prisma/client versions (${distinct.join(", ")}); Crashpad can't tell which one runs each call` };
  if (vs.length) return { problem: `the exact @prisma/client version isn't in a lockfile (package.json declares ${vs.map((v) => v.from).join(", ")}); Crashpad only runs Prisma at the version the project resolves` };
  return { problem: "no @prisma/client version was found in the project's lockfiles or package.json" };
}

type Prepared = { ok: true; info: PrismaSideInfo; client: string; adapter: "pg" | null } | { ok: false; info: PrismaSideInfo };

async function prepareSide(source: Source, setup: PrismaSetup | undefined, schemaPath: string, log: (m: string) => void, clientImport?: string): Promise<Prepared> {
  const info: PrismaSideInfo = { version: null, versionFrom: null, schemaPath, schemaNotes: [], problem: null };
  const v = exactVersion(setup);
  if ("problem" in v) return { ok: false, info: { ...info, problem: v.problem } };
  info.version = v.version;
  info.versionFrom = v.from;
  const vp = prismaVersionProblem(v.version);
  if (vp) return { ok: false, info: { ...info, problem: vp } };
  const schema = await prepareSchema(source, schemaPath, { major: Number(v.version.split(".")[0]), clientImport });
  if (!schema.ok) return { ok: false, info: { ...info, problem: schema.reason } };
  info.schemaNotes = schema.schema.notes;
  log(`installing Prisma ${v.version} (prisma and @prisma/client only, lifecycle scripts disabled)`);
  const tc = await ensureToolchain(v.version, { adapter: schema.schema.adapter });
  if (!tc.ok) return { ok: false, info: { ...info, problem: tc.reason } };
  log(`generating Prisma Client ${v.version} from ${schemaPath} (${source.label})`);
  const gen = await generateClient(tc, schema.schema);
  if (!gen.ok) return { ok: false, info: { ...info, problem: gen.reason } };
  return { ok: true, info, client: gen.dir, adapter: schema.schema.adapter };
}

function runnerPath(): string {
  const self = fileURLToPath(import.meta.url);
  return path.join(path.dirname(self), self.endsWith(".ts") ? "runner.ts" : "runner.js");
}

async function runJob(clientDir: string, adapter: "pg" | null, mode: "compare" | "candidate-only" | "fidelity", baseUrl: string | null, candUrl: string, calls: PrismaCall[], o: DiffOptions, reference?: { client: string; entry: string }): Promise<{ results: Outcome[] } | { error: string }> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "crashpad-prisma-"));
  try {
    const jobPath = path.join(tmp, "job.json");
    const outPath = path.join(tmp, "out.json");
    // The job holds test-database URLs: readable by this user only.
    fs.writeFileSync(jobPath, JSON.stringify({ client: clientDir, adapter, mode, baseUrl, candUrl, ...(reference ? { reference } : {}), calls: calls.map((c) => ({ id: c.id, model: c.model, action: c.action, args: c.args, category: c.category, ...(c.omit ? { omit: c.omit } : {}), ...(c.exts ? { exts: c.exts } : {}), ...(c.readReplicas ? { readReplicas: true } : {}) })), maxRows: o.maxRows, statementTimeoutMs: o.statementTimeoutMs, deadline: o.deadline }), { mode: 0o600 });
    const home = path.join(path.dirname(path.dirname(path.dirname(clientDir))), "home");
    const timeout = Math.max(30_000, o.deadline - Date.now() + 30_000);
    const r = await new Promise<{ code: number; out: string }>((resolve) => {
      execFile(process.execPath, [runnerPath(), jobPath, outPath], { cwd: tmp, env: toolchainEnv(home), timeout, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => resolve({ code: err ? 1 : 0, out: `${stdout}${stderr}` }));
    });
    if (!fs.existsSync(outPath)) return { error: `Crashpad's Prisma runner exited without results: ${r.out.trim().split("\n").slice(-3).join(" ").slice(0, 400)}` };
    const parsed = JSON.parse(fs.readFileSync(outPath, "utf8")) as { results?: Outcome[]; error?: string };
    if (parsed.error) return { error: `Crashpad's Prisma runner failed: ${parsed.error.split("\n")[0]}` };
    return { results: parsed.results ?? [] };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

export async function runPrismaCalls(input: PrismaRunInput): Promise<PrismaRunResult> {
  const log = input.log ?? (() => {});
  const baseCalls = input.base.discovery.prismaCalls ?? [];
  const baseKeys = new Set(baseCalls.map((c) => c.key));
  const candOnly = (input.candidate.discovery.prismaCalls ?? []).filter((c) => !baseKeys.has(c.key));
  const findings: QueryFinding[] = [];
  const unsupported: UnsupportedQuery[] = [];
  const empty: PrismaSideInfo = { version: null, versionFrom: null, schemaPath: null, schemaNotes: [], problem: null };
  const summary: PrismaSummary = { found: 0, extracted: new Set([...baseCalls, ...candOnly].map((c) => c.id.replace(/#v\d+$/, ""))).size, ran: 0, withChosenInputs: 0, inputSources: {}, baseline: empty, candidate: null };
  const notRun = (calls: PrismaCall[], reason: string) => {
    for (const c of calls) unsupported.push({ via: "prisma-model", origin: c.origin, construct: c.construct, category: c.category, reason });
  };
  const baseUrl = input.server.appDatabaseUrl(input.baseDb);
  const candUrl = input.server.appDatabaseUrl(input.candDb);

  // Each call runs with the client generated from the schema its PrismaClient's package owns.
  // Calls are grouped by schema, and, in a schema with several Prisma Client generators, by where their client
  // imports PrismaClient from (which picks the generator).
  const bySchema = async (calls: PrismaCall[], setup: PrismaSetup | undefined, source: Source): Promise<[string, PrismaCall[], string | undefined][]> => {
    const groups = new Map<string, { schema: string; clientImport: string | undefined; calls: PrismaCall[] }>();
    const multi = new Map<string, boolean>();
    for (const c of calls) {
      const s = schemaForCall(setup, c.clientAt);
      if ("problem" in s) {
        notRun([c], s.problem);
        continue;
      }
      if (!multi.has(s.schema)) multi.set(s.schema, (await clientGeneratorCount(source, s.schema)) > 1);
      const clientImport = multi.get(s.schema) ? c.clientImport : undefined;
      const key = `${s.schema}\u0000${clientImport ?? ""}`;
      const g = groups.get(key) ?? { schema: s.schema, clientImport, calls: [] };
      g.calls.push(c);
      groups.set(key, g);
    }
    return [...groups.values()].sort((a, b) => b.calls.length - a.calls.length).map((g) => [g.schema, g.calls, g.clientImport]);
  };
  const sides: PrismaSideInfo[] = [];
  for (const [schemaPath, calls, clientImport] of await bySchema(baseCalls, input.base.discovery.prisma, input.base.source)) {
    const side = await prepareSide(input.base.source, input.base.discovery.prisma, schemaPath, log, clientImport);
    sides.push(side.info);
    if (!side.ok) notRun(calls, side.info.problem!);
    else {
      log(`running ${calls.length} Prisma model call(s) with the baseline client (${schemaPath}) on both databases`);
      const r = await runJob(side.client, side.adapter, "compare", baseUrl, candUrl, calls, input.options);
      if ("error" in r) notRun(calls, r.error);
      else collect(r.results, calls, "baseline-query-on-migrated-schema", side.info, findings, unsupported);
      if (process.env.CRASHPAD_PRISMA_FIDELITY && sides.length === 1) summary.fidelity = await fidelity(input, schemaPath, side, calls, findings, baseUrl, clientImport);
    }
  }
  if (sides[0]) summary.baseline = sides[0];
  const candSides: PrismaSideInfo[] = [];
  for (const [schemaPath, calls, clientImport] of await bySchema(candOnly, input.candidate.discovery.prisma, input.candidate.source)) {
    const side = await prepareSide(input.candidate.source, input.candidate.discovery.prisma, schemaPath, log, clientImport);
    candSides.push(side.info);
    if (!side.ok) notRun(calls, side.info.problem!);
    else {
      log(`running ${calls.length} new Prisma model call(s) with the candidate client (${schemaPath}) on the migrated database`);
      const r = await runJob(side.client, side.adapter, "candidate-only", null, candUrl, calls, input.options);
      if ("error" in r) notRun(calls, r.error);
      else collect(r.results, calls, "candidate-query-on-migrated-schema", side.info, findings, unsupported);
    }
  }
  if (candSides[0]) summary.candidate = candSides[0];
  if (sides.length > 1 || candSides.length > 1) summary.otherSchemas = [...sides.slice(1), ...candSides.slice(1)];
  summary.ran = findings.length;
  // Schema/migration disagreements at the baseline, one entry per missing column or table, with evidence.
  const byObject = new Map<string, QueryFinding[]>();
  for (const f of findings) if (f.baselineIncompatibility) byObject.set(`${f.baselineIncompatibility.kind}:${f.baselineIncompatibility.object}`, [...(byObject.get(`${f.baselineIncompatibility.kind}:${f.baselineIncompatibility.object}`) ?? []), f]);
  if (byObject.size) {
    summary.baselineIncompatibilities = [];
    for (const fs of byObject.values()) {
      const inc = fs[0]!.baselineIncompatibility!;
      const schemaPath = summary.baseline.schemaPath;
      const declared = schemaPath ? await schemaDeclaration(input.base.source, schemaPath, inc) : null;
      summary.baselineIncompatibilities.push({ ...inc, calls: fs.length, declaredAt: declared, examples: fs.slice(0, 3).map((f) => ({ at: `${f.origin.path}:${f.origin.line}`, sql: f.sql.split(";\n")[0]!.slice(0, 400) })) });
    }
  }
  const variantCalls = [...baseCalls, ...candOnly].filter((c) => c.variant);
  if (variantCalls.length) summary.variants = { calls: variantCalls.length, sites: new Set(variantCalls.map((c) => c.id.replace(/#v\d+$/, ""))).size };
  const baseUnsupported = input.base.discovery.unsupported.filter((u) => u.via === "prisma-model");
  const candUnsupported = input.candidate.discovery.unsupported.filter((u) => u.via === "prisma-model" && !baseUnsupported.some((b) => b.construct === u.construct && b.origin.path === u.origin.path));
  summary.found = summary.extracted + baseUnsupported.length + candUnsupported.length;
  for (const f of findings) {
    if (f.params.some((p) => p.source !== "literal")) summary.withChosenInputs++;
    for (const p of f.params) summary.inputSources[p.source] = (summary.inputSources[p.source] ?? 0) + 1;
  }
  return { findings, unsupported, summary };
}

/** Categories the fidelity sample is stratified over. */
function fidelityCategories(c: PrismaCall): string[] {
  const out: string[] = [];
  const a = (c.args ?? {}) as Record<string, unknown>;
  const relational = (o: unknown): boolean => !!o && typeof o === "object" && Object.values(o as Record<string, unknown>).some((v) => v === true ? false : !!v && typeof v === "object" && !("$crashpad" in (v as object)));
  if (a.include || relational(a.select)) out.push("relations");
  if (c.omit) out.push("omit");
  if (c.inTransactionCallback) out.push("transaction");
  if (c.exts?.length) out.push("extended client");
  if (c.readReplicas) out.push("read replicas");
  if (c.variant) out.push("variant");
  out.push(c.category === "write" ? "write" : "read");
  return out;
}

/**
 * Validation hook, never used by checks (CRASHPAD_PRISMA_FIDELITY=<sample>:<seed>): a stratified, seeded
 * sample of the calls that ran is run again through Crashpad's client and through a client generated with
 * the project's own generator block (prisma-client or prisma-client-js), with the same inputs on the same
 * database, and their SQL, parameters, results and stored data are compared. No application module is
 * loaded. Calls on extended clients get an identity query extension with the recorded scope, and read
 * replicas the real @prisma/extension-read-replicas at the project's version.
 */
async function fidelity(input: PrismaRunInput, schemaPath: string, side: Extract<Prepared, { ok: true }>, calls: PrismaCall[], findings: QueryFinding[], baseUrl: string, clientImport?: string): Promise<FidelityReport> {
  const [n, seed] = (process.env.CRASHPAD_PRISMA_FIDELITY ?? "30:1").split(":").map(Number) as [number, number];
  const okIds = new Set(findings.filter((f) => f.via === "prisma-model" && f.question === "baseline-query-on-migrated-schema" && f.baseline.status === "ok").map((f) => f.id));
  const ran = calls.filter((c) => okIds.has(c.id)).sort((a, b) => (a.id < b.id ? -1 : 1));
  // mulberry32
  let t = seed >>> 0;
  const rand = () => {
    t = (t + 0x6d2b79f5) >>> 0;
    let x = Math.imul(t ^ (t >>> 15), 1 | t);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
  for (let i = ran.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [ran[i], ran[j]] = [ran[j]!, ran[i]!];
  }
  // Stratified: up to an equal share per category, then filled from the rest in shuffled order.
  const cats = new Map<string, PrismaCall[]>();
  for (const c of ran) for (const k of fidelityCategories(c)) cats.set(k, [...(cats.get(k) ?? []), c]);
  const share = Math.max(1, Math.ceil(n / Math.max(1, cats.size)));
  const chosen = new Set<PrismaCall>();
  for (const list of cats.values()) for (const c of list.slice(0, share)) if (chosen.size < n) chosen.add(c);
  for (const c of ran) if (chosen.size < n) chosen.add(c);
  const sample = [...chosen];
  const result: FidelityReport = { sampled: sample.length, compared: 0, matches: 0, byDimension: { sql: 0, params: 0, result: 0, state: { compared: 0, matches: 0 } }, byCategory: {}, mismatches: [], gaps: [] };
  const major = Number(side.info.version!.split(".")[0]);
  const schema = await prepareSchema(input.base.source, schemaPath, { projectGenerator: true, major, clientImport });
  if (!schema.ok) return { ...result, notComparable: schema.reason };
  result.reference = schema.schema.notes.join("; ");
  const packages: Record<string, string> = {};
  if (sample.some((c) => c.readReplicas)) {
    const v = (await projectLibraryVersions(input.base.source, ".", ["@prisma/extension-read-replicas"]))["@prisma/extension-read-replicas"]?.find((x) => x.resolved)?.version;
    if (!v) return { ...result, notComparable: "the project's @prisma/extension-read-replicas version wasn't found" };
    packages["@prisma/extension-read-replicas"] = v;
  }
  const tc = await ensureToolchain(side.info.version!, { adapter: schema.schema.adapter, packages });
  if (!tc.ok) return { ...result, notComparable: tc.reason };
  const gen = await generateClient(tc, schema.schema);
  if (!gen.ok) return { ...result, notComparable: gen.reason };
  const r = await runJob(side.client, side.adapter, "fidelity", baseUrl, baseUrl, sample, { ...input.options, deadline: Date.now() + 900_000 }, { client: gen.dir, entry: schema.schema.entry ?? "index.js" });
  if ("error" in r) return { ...result, notComparable: r.error };
  const byId = new Map(sample.map((c) => [c.id, c]));
  for (const k of new Set(sample.flatMap(fidelityCategories))) result.byCategory![k] = { sampled: sample.filter((c) => fidelityCategories(c).includes(k)).length, compared: 0, matches: 0 };
  for (const o of r.results) {
    const call = byId.get(o.id);
    if (!call) continue;
    if (o.status !== "ran") {
      result.gaps!.push({ id: o.id, why: o.reason });
      continue;
    }
    const a1 = o.b1!;
    const r1 = o.c1;
    const a2 = o.b2;
    if (a1.status !== r1.status) {
      result.gaps!.push({ id: o.id, why: `different outcomes: Crashpad's client ${a1.status}${a1.error ? ` (${a1.error.name})` : ""}, the project's ${r1.status}${r1.error ? ` (${r1.error.name}: ${r1.error.message.slice(0, 160)})` : ""}` });
      result.mismatches.push({ id: o.id, categories: fidelityCategories(call), what: ["outcome"], crashpad: a1.sql, project: r1.sql });
      continue;
    }
    if (a1.status !== "ok" || !a2 || a2.status !== "ok") {
      result.gaps!.push({ id: o.id, why: `not comparable: ${a1.status}${a1.error ? ` (${a1.error.name})` : ""}` });
      continue;
    }
    const what: string[] = [];
    const norm = (q: string) => q.replace(/\s+/g, " ").trim();
    if (JSON.stringify(a1.sql.map(norm)) !== JSON.stringify(r1.sql.map(norm))) what.push("sql");
    // Parameters that differ between Crashpad's two identical runs (generated ids, now()) aren't compared.
    const pv = (x: Run) => x.params ?? [];
    const volatileP = new Set(pv(a1).flatMap((p, i) => (p !== pv(a2)[i] ? [i] : [])));
    if (pv(a1).length !== pv(r1).length || pv(a1).some((p, i) => !volatileP.has(i) && p !== pv(r1)[i])) what.push("params");
    const vol = volatilePaths(a1.result, a2.result);
    if (JSON.stringify(canonical(a1.result, vol, "")) !== JSON.stringify(canonical(r1.result, vol, ""))) what.push("result");
    if (call.category === "write") {
      if (a1.state && r1.state) {
        result.byDimension!.state.compared++;
        const st = compareState(a1.state, r1.state, a2.state ?? null);
        if (st.difference || st.incomplete) what.push("state");
        else result.byDimension!.state.matches++;
      } else result.gaps!.push({ id: o.id, why: `stored data not compared: ${a1.stateSkipped ?? r1.stateSkipped ?? a1.captureIncomplete ?? r1.captureIncomplete ?? "no written table identified"}` });
    }
    result.compared++;
    if (!what.includes("sql")) result.byDimension!.sql++;
    if (!what.includes("params")) result.byDimension!.params++;
    if (!what.includes("result")) result.byDimension!.result++;
    for (const k of fidelityCategories(call)) result.byCategory![k]!.compared++;
    if (!what.length) {
      result.matches++;
      for (const k of fidelityCategories(call)) result.byCategory![k]!.matches++;
    } else result.mismatches.push({ id: o.id, categories: fidelityCategories(call), what, crashpad: a1.sql, project: r1.sql });
  }
  return result;
}

function collect(results: Outcome[], calls: PrismaCall[], question: QueryFinding["question"], side: PrismaSideInfo, findings: QueryFinding[], unsupported: UnsupportedQuery[]): void {
  const byId = new Map(calls.map((c) => [c.id, c]));
  const seen = new Set<string>();
  for (const r of results) {
    const call = byId.get(r.id);
    if (!call) continue;
    seen.add(r.id);
    if (r.status === "unsupported") {
      unsupported.push({ via: "prisma-model", origin: call.origin, construct: call.construct, category: call.category, reason: r.reason });
      continue;
    }
    const first = question === "candidate-query-on-migrated-schema" ? r.c1 : r.b1!;
    if (first.status === "invalid") {
      unsupported.push({ via: "prisma-model", origin: call.origin, construct: call.construct, category: call.category, reason: `Prisma Client rejected the reconstructed arguments, so the call wasn't run as the application runs it: ${first.error?.message.slice(0, 300) ?? ""}` });
      continue;
    }
    findings.push(toFinding(call, r, question, side));
  }
  for (const c of calls) if (!seen.has(c.id)) unsupported.push({ via: "prisma-model", origin: c.origin, construct: c.construct, category: c.category, reason: "Crashpad's Prisma runner returned no result for this call" });
}

function sideRun(r: Run | undefined): SideRun {
  if (!r) return { status: "not-run" };
  const status: SideRun["status"] = r.status === "invalid" ? "error" : r.status;
  return { status, ...(r.error ? { error: { code: r.error.code, name: r.error.name, message: r.error.message } } : {}), ...(Array.isArray(r.result) ? { rowCount: r.result.length } : r.status === "ok" ? { rowCount: r.result === null ? 0 : 1 } : {}), durationMs: r.durationMs };
}

/** A P2022/P2021 (or SQLSTATE 42703/42P01) error names the column or table the database lacks. */
function missingObject(r: Run): { kind: "missing-column" | "missing-table"; object: string } | null {
  const e = r.error;
  if (!e) return null;
  const col = /column `([^`]+)` does not exist/i.exec(e.message) ?? (e.name === "P2022" || e.code === "42703" ? /column "?([\w.]+)"? (?:of relation "?(\w+)"? )?does not exist/i.exec(e.message) : null);
  if (col && col[1] !== "(not available)" && (e.name === "P2022" || e.code === "42703" || /P2022/.test(e.message))) return { kind: "missing-column", object: col[2] ? `${col[2]}.${col[1]}` : col[1]!.split(".").slice(-2).join(".") };
  const tab = /table `([^`]+)` does not exist/i.exec(e.message) ?? (e.code === "42P01" ? /relation "?([\w.]+)"? does not exist/i.exec(e.message) : null);
  if (tab && (e.name === "P2021" || e.code === "42P01" || /P2021/.test(e.message))) return { kind: "missing-table", object: tab[1]!.split(".").slice(-1)[0]! };
  // Older driver adapters don't pass the name on ("The column `(not available)` …"); PostgreSQL's own message does.
  const db = r.databaseError ?? "";
  if (e.name === "P2022" || e.name === "P2021" || /^42703|^42P01/.test(db)) {
    const c = /^42703: column "?([\w]+)"?\.?"?([\w]*)"? (?:of relation "?(\w+)"? )?does not exist/i.exec(db);
    if (c) {
      const [, a, b, rel] = c as unknown as [string, string, string, string | undefined];
      if (rel) return { kind: "missing-column", object: `${rel}.${a}` };
      if (b) return { kind: "missing-column", object: `${a}.${b}` };
      const fromSql = r.failedStatement ? new RegExp(`"([^"]+)"\\."${a}"`).exec(r.failedStatement)?.[1] : null;
      return { kind: "missing-column", object: fromSql ? `${fromSql}.${a}` : a };
    }
    const t = /^42P01: relation "?([\w.]+)"? does not exist/i.exec(db);
    if (t) return { kind: "missing-table", object: t[1]!.split(".").slice(-1)[0]! };
  }
  return null;
}

/** Where the schema declares a model's table, or a field's column (multi-file schemas included). */
async function schemaDeclaration(source: Source, schemaPath: string, inc: { kind: string; object: string }): Promise<{ file: string; line: number; text: string } | null> {
  const files = schemaPath.endsWith(".prisma") ? [schemaPath] : (await prismaFilesOf(source, schemaPath)).map((f) => `${schemaPath}/${f}`);
  const [table, column] = inc.kind === "missing-column" ? (inc.object.split(".") as [string, string]) : [inc.object, null];
  for (const file of files) {
    const text = await source.readFile(file);
    if (text === null) continue;
    const lines = text.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const m = /^\s*model\s+(\w+)\s*\{/.exec(lines[i]!);
      if (!m) continue;
      let end = i + 1;
      while (end < lines.length && !/^\}/.test(lines[end]!)) end++;
      const block = lines.slice(i, end);
      const mapped = /@@map\(\s*"([^"]+)"\s*\)/.exec(block.join("\n"))?.[1] ?? m[1];
      if (mapped !== table) continue;
      if (!column) return { file, line: i + 1, text: lines[i]!.trim() };
      for (let k = i + 1; k < end; k++) {
        const f = /^\s*(\w+)\s+\S+/.exec(lines[k]!);
        if (!f) continue;
        const col = /@map\(\s*"([^"]+)"\s*\)/.exec(lines[k]!)?.[1] ?? f[1];
        if (col === column) return { file, line: k + 1, text: lines[k]!.trim() };
      }
    }
  }
  return null;
}

function errText(r: Run): string {
  if (!r.error) return r.status;
  return `${r.error.name}${r.error.code ? ` (SQLSTATE ${r.error.code})` : ""}: ${r.error.message}`;
}

export function toFinding(call: PrismaCall, r: Extract<Outcome, { status: "ran" }>, question: QueryFinding["question"], side: PrismaSideInfo): QueryFinding {
  const shown = question === "candidate-query-on-migrated-schema" ? r.c1 : r.b1!;
  const params: ParamUsed[] = r.inputs.map((u, i) => ({ n: i + 1, value: u.value, source: u.source, basis: `${u.basis}, for ${u.expr} at ${u.at}` }));
  const notes: string[] = [...r.notes];
  if (shown.sql.length > 1) notes.push(`Prisma's engine sent ${shown.sql.length} SQL statements for this call; all ran in one rolled-back transaction`);
  if (call.variant) notes.push(`argument variant ${call.variant.index} of ${call.variant.of} for this call site, from runtime choices: ${call.variant.choices}`);
  if (call.inTransactionCallback) notes.push("this call is inside an interactive $transaction callback; it was run on its own, so earlier statements of that transaction didn't run first");
  if (r.inputs.some((u) => u.source === "default")) notes.push("some runtime values weren't data (take, skip, sort direction, increments); Crashpad used the defaults listed in the inputs");
  const head = {
    id: call.id,
    question,
    via: "prisma-model" as const,
    origin: call.origin,
    category: call.category,
    sql: shown.sql.join(";\n"),
    params,
    compiledWith: `Prisma ${side.version} (${side.versionFrom}); SQL from Prisma's engine, client generated from the ${question === "candidate-query-on-migrated-schema" ? "candidate" : "baseline"} schema${side.schemaNotes.length ? `; ${side.schemaNotes.join("; ")}` : ""}`,
  };
  const done = (status: QueryStatus, message: string, extra: Partial<QueryFinding> = {}): QueryFinding => ({ ...head, status, message, baseline: sideRun(r.b1), candidate: sideRun(r.c1), notes, ...extra });

  if (question === "candidate-query-on-migrated-schema") {
    const c = r.c1;
    if (c.status === "ok") return done("runs-on-migrated", "New Prisma call runs on the migrated database", { notes: [...notes, "a call that is new in this commit has no baseline result to compare; only whether it runs was checked", ...(c.captureIncomplete ? [`the SQL shown may be incomplete: ${c.captureIncomplete}`] : [])] });
    if (c.status === "error" && inputDependent(c.error)) return done("inconclusive", `New Prisma call fails with the inputs Crashpad chose: ${errText(c)}. This is a data or constraint failure for these synthetic inputs, not evidence that the call can't run on the migrated schema; there is no baseline run to compare it with`);
    if (c.status === "error") return done("regression", `New Prisma call fails on the migrated database: ${errText(c)}`);
    return done("inconclusive", `New Prisma call: ${c.status === "timeout" ? "exceeded the statement time limit" : c.status === "truncated" ? "returned too many rows to compare" : "not run (time limit)"}`);
  }
  const b1 = r.b1!;
  if (b1.status === "not-run") return done("inconclusive", "Not run: the total time limit was reached");
  if (b1.status === "error") {
    // The client generated from the baseline schema expects a column or table that the baseline migrations don't
    // create: a schema/migration disagreement at the baseline, not something the candidate changed.
    const inc = missingObject(b1);
    if (inc && !head.sql && b1.failedStatement) head.sql = b1.failedStatement;
    if (inc) return done("could-not-run-at-baseline", `The client generated from the baseline schema expects ${inc.kind === "missing-column" ? "column" : "table"} ${inc.object}, which the baseline database built from the baseline migrations doesn't have, so the schema and the migrations disagree at the baseline. This is not a change made by the candidate; whether a deployed database has ${inc.kind === "missing-column" ? "the column" : "the table"} isn't known from this run (${errText(b1)})`, { baselineIncompatibility: inc });
    return done("could-not-run-at-baseline", `Fails on the baseline database with these inputs: ${errText(b1)}`);
  }
  if (b1.status !== "ok") return done("inconclusive", `Baseline ${b1.status === "timeout" ? "exceeded the statement time limit" : "returned too many rows to compare"}`);
  const c1 = r.c1;
  if (c1.status === "error") return done("regression", `Works on the baseline schema, fails after the migration (baseline Prisma Client on the migrated database): ${errText(c1)}`);
  if (c1.status !== "ok") return done("inconclusive", c1.status === "timeout" ? "The migrated database exceeded the statement time limit" : c1.status === "truncated" ? "The migrated database returned too many rows to compare" : "Not run: the total time limit was reached");
  const b2 = r.b2;
  if (!b2 || b2.status !== "ok") return done("inconclusive", `The repeat baseline run, used to find values that differ between identical runs, didn't complete: ${b2 ? errText(b2) : "not run"}`);

  const volatile = volatilePaths(b1.result, b2.result);
  if (volatile.size) notes.push(`values at ${[...volatile].slice(0, 8).join(", ")}${volatile.size > 8 ? ", …" : ""} differ between identical runs (for example now() or generated ids), so they weren't compared`);
  const cb = canonical(b1.result, volatile, "");
  const cc = canonical(c1.result, volatile, "");
  if (JSON.stringify(cb) !== JSON.stringify(cc)) {
    const d = describeDiff(cb, cc, "");
    return done("changed-result", `The result changed after the migration: ${d.slice(0, 3).join("; ")}${d.length > 3 ? "; …" : ""}`, { diff: { columns: d.slice(0, 20) } });
  }
  if (JSON.stringify(stripVolatile(b1.result, volatile, "")) !== JSON.stringify(stripVolatile(c1.result, volatile, ""))) notes.push("the same records came back in a different order; this isn't counted as a difference");
  if (call.category === "write") {
    // Missing evidence about what was stored is never a pass: the result matched, the rest is unknown.
    const lost = b1.captureIncomplete ?? c1.captureIncomplete ?? b2.captureIncomplete;
    if (lost) return done("inconclusive", `Same result, but what the call stored couldn't be compared: ${lost}`);
    if (b1.state && c1.state) {
      const st = compareState(b1.state, c1.state, b2.state ?? null);
      notes.push(...st.notes);
      if (st.incomplete) return done("inconclusive", `Same result, but what the call stored couldn't be compared: ${st.incomplete}`);
      notes.push(`stored data was compared in the table(s) Prisma's SQL wrote to (${Object.keys(b1.state).join(", ") || "none"}); rows changed elsewhere by cascades or triggers weren't compared`);
      if (st.difference) return done("changed-result", `The database holds different data after the call: ${st.difference}`, { diff: { state: st.difference } });
    } else {
      const why = b1.stateSkipped ?? c1.stateSkipped ?? b2.stateSkipped ?? "the written tables couldn't be identified from Prisma's SQL";
      notes.push(`what the call left in its tables wasn't compared: ${why}; only the result was`);
      return done("same", "Same result before and after the migration (stored data not compared)", { stateNotCompared: why });
    }
  } else if (b1.captureIncomplete ?? c1.captureIncomplete) notes.push(`the SQL shown may be incomplete: ${b1.captureIncomplete ?? c1.captureIncomplete}`);
  return done("same", "Same result before and after the migration");
}

/**
 * Failures that depend on the inputs (missing records, unique/foreign-key/not-null conflicts,
 * invalid values) rather than on whether the call fits the schema. Without a baseline run they
 * say nothing about the migration.
 */
export function inputDependent(e: { code: string | null; name: string } | undefined): boolean {
  if (!e) return false;
  if (/^P20(00|02|03|04|11|14|15|17|18|25)$/.test(e.name)) return true;
  return !!e.code && (e.code.startsWith("23") || e.code.startsWith("22"));
}

// ------------------------------------------------------------ result comparison

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** path pattern (array positions as [*]) → sorted list of leaf values. */
function leaves(v: unknown, at: string, out: Map<string, string[]>): Map<string, string[]> {
  if (Array.isArray(v)) for (const x of v) leaves(x, `${at}[*]`, out);
  else if (isObj(v)) for (const [k, x] of Object.entries(v)) leaves(x, at ? `${at}.${k}` : k, out);
  else {
    const l = out.get(at) ?? [];
    l.push(JSON.stringify(v));
    out.set(at, l);
  }
  return out;
}

function volatilePaths(a: unknown, b: unknown): Set<string> {
  const la = leaves(a, "", new Map());
  const lb = leaves(b, "", new Map());
  const out = new Set<string>();
  for (const k of new Set([...la.keys(), ...lb.keys()])) {
    const x = (la.get(k) ?? []).sort();
    const y = (lb.get(k) ?? []).sort();
    if (x.length !== y.length || x.some((v, i) => v !== y[i])) out.add(k || "(result)");
  }
  return out;
}

function stripVolatile(v: unknown, volatile: Set<string>, at: string): unknown {
  if (volatile.has(at || "(result)")) return "<varies>";
  if (Array.isArray(v)) return v.map((x) => stripVolatile(x, volatile, `${at}[*]`));
  if (isObj(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, stripVolatile(x, volatile, at ? `${at}.${k}` : k)]));
  return v;
}

/** Volatile values replaced, and every array compared as a multiset (sorted). */
function canonical(v: unknown, volatile: Set<string>, at: string): unknown {
  if (volatile.has(at || "(result)")) return "<varies>";
  if (Array.isArray(v)) return v.map((x) => canonical(x, volatile, `${at}[*]`)).sort((x, y) => (JSON.stringify(x) < JSON.stringify(y) ? -1 : JSON.stringify(x) > JSON.stringify(y) ? 1 : 0));
  if (isObj(v)) return Object.fromEntries(Object.keys(v).sort().map((k) => [k, canonical(v[k], volatile, at ? `${at}.${k}` : k)]));
  return v;
}

function describeDiff(a: unknown, b: unknown, at: string): string[] {
  const here = at || "result";
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return [`${here} has ${b.length} item(s) after the migration; ${a.length} before`];
    const out: string[] = [];
    a.forEach((x, i) => out.push(...describeDiff(x, b[i], `${at}[${i}]`)));
    return out;
  }
  if (isObj(a) && isObj(b)) {
    const out: string[] = [];
    for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
      const p = at ? `${at}.${k}` : k;
      if (!(k in b)) out.push(`${p} is missing`);
      else if (!(k in a)) out.push(`${p} is new`);
      else out.push(...describeDiff(a[k], b[k], p));
    }
    return out;
  }
  return JSON.stringify(a) === JSON.stringify(b) ? [] : [`${here} was ${JSON.stringify(a)?.slice(0, 80)}, now ${JSON.stringify(b)?.slice(0, 80)}`];
}

export function compareState(b1: Record<string, string[]>, c1: Record<string, string[]>, b2: Record<string, string[]> | null): { difference: string | null; incomplete?: string; notes: string[] } {
  const notes: string[] = [];
  // Two identical baseline runs that disagree on which tables were written mean the capture
  // can't be relied on for this call: neither a difference nor a match is established.
  const names = (x: Record<string, string[]>) => Object.keys(x).sort().join(",");
  if (b2 && names(b1) !== names(b2)) return { difference: null, incomplete: `two identical baseline runs showed writes to different tables (${names(b1) || "none"} / ${names(b2) || "none"})`, notes };
  const tables = new Set([...Object.keys(b1), ...Object.keys(c1)]);
  for (const t of tables) {
    if (!b1[t] || !c1[t]) return { difference: `the call wrote to ${t} on the ${b1[t] ? "baseline" : "migrated"} database only (tables written: baseline ${names(b1) || "none"}; migrated ${names(c1) || "none"})`, notes };
    const r1 = b1[t]!.map((x) => JSON.parse(x) as Record<string, unknown>);
    const rc = c1[t]!.map((x) => JSON.parse(x) as Record<string, unknown>);
    const volatile = new Set<string>();
    if (b2?.[t]) {
      const r2 = b2[t]!.map((x) => JSON.parse(x) as Record<string, unknown>);
      for (const k of new Set([...r1, ...r2].flatMap((r) => Object.keys(r)))) {
        const a = r1.map((r) => JSON.stringify(r[k] ?? null)).sort();
        const b = r2.map((r) => JSON.stringify(r[k] ?? null)).sort();
        if (a.length !== b.length || a.some((v, i) => v !== b[i])) volatile.add(k);
      }
    }
    if (volatile.size) notes.push(`stored values of ${t}.${[...volatile].join(", ")} differ between identical runs, so they weren't compared`);
    const k1 = new Set(r1.flatMap((r) => Object.keys(r)).filter((k) => !volatile.has(k)));
    const kc = new Set(rc.flatMap((r) => Object.keys(r)).filter((k) => !volatile.has(k)));
    const common = [...k1].filter((k) => kc.has(k)).sort();
    const gone = [...k1].filter((k) => !kc.has(k));
    if (gone.length) notes.push(`${t} no longer has ${gone.join(", ")} after the migration; stored data was compared on the remaining columns`);
    const proj = (rows: Record<string, unknown>[]) => rows.map((r) => JSON.stringify(common.map((k) => r[k] ?? null))).sort();
    const a = proj(r1);
    const b = proj(rc);
    if (a.length !== b.length || a.some((v, i) => v !== b[i])) return { difference: `${t} holds different rows (${a.length} before, ${b.length} after; compared on ${common.length} shared column(s))`, notes };
  }
  return { difference: null, notes };
}
