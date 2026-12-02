/**
 * Runs reconstructed Prisma model calls through a Prisma Client generated from a project's
 * schema. This file runs in a separate Node process (see engine.ts) with a minimal
 * environment: it loads Prisma's generated client and nothing from the application.
 *
 * Every call runs inside an interactive transaction that is always rolled back. Reads start
 * with SET TRANSACTION READ ONLY. Every statement has a time limit. The SQL Prisma's engine
 * sends is recorded from Prisma's own query log.
 *
 * Self-contained on purpose (no imports from Crashpad), and written in erasable TypeScript
 * so Node can run it directly.
 */
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { CaptureIncomplete, isMarker as isSyncMarker, lateWrites, logSync, writtenTables } from "./capture.ts";

interface Call { id: string; model: string; action: string; args: unknown; category: "read" | "write"; omit?: unknown; exts?: { query: { model: string; ops: string[] | "*" }[] }[]; readReplicas?: boolean }
interface Job {
  client: string;
  /** "pg": the schema uses Prisma's query compiler, which runs through @prisma/adapter-pg. */
  adapter: "pg" | null;
  mode: "compare" | "candidate-only" | "fidelity";
  /** Fidelity (validation only): the reference client generated with the project's own generator block. */
  reference?: { client: string; entry: string };
  baseUrl: string | null;
  candUrl: string;
  calls: Call[];
  maxRows: number;
  statementTimeoutMs: number;
  deadline: number;
}
interface Used { n: number; expr: string; at: string; value: string | null; source: "sampled-from-data" | "generated" | "literal" | "default"; basis: string }
interface Run {
  status: "ok" | "error" | "timeout" | "truncated" | "invalid" | "not-run";
  result?: unknown;
  error?: { code: string | null; name: string; message: string };
  sql: string[];
  /** Fidelity only: each statement's parameters, as Prisma's query log gives them. */
  params?: string[];
  /** On an error (driver adapter): the statement that failed, as sent. */
  failedStatement?: string;
  /** On an error (driver adapter): the database's own error message for it ("42703: column users.x does not exist"). */
  databaseError?: string;
  state?: Record<string, string[]>;
  stateSkipped?: string;
  /** The statement log for this call is incomplete: the SQL shown and the written tables aren't known. */
  captureIncomplete?: string;
  durationMs: number;
}
type Outcome = { id: string; status: "unsupported"; reason: string } | { id: string; status: "ran"; inputs: Used[]; notes: string[]; b1?: Run; c1: Run; b2?: Run };

class Rollback extends Error {
  value: unknown;
  state: Record<string, string[]> | undefined;
  stateSkipped: string | undefined;
  captureIncomplete: string | undefined;
  constructor(value: unknown, state?: Record<string, string[]>, stateSkipped?: string, captureIncomplete?: string) {
    super("crashpad rollback");
    this.value = value;
    this.state = state;
    this.stateSkipped = stateSkipped;
    this.captureIncomplete = captureIncomplete;
  }
}
class Untypable extends Error {}

const SENSITIVE = /pass(word)?|secret|token|api[_-]?key|ssn|card|cvv|salt|hash/i;

const job = JSON.parse(fs.readFileSync(process.argv[2]!, "utf8")) as Job;
const require = createRequire(import.meta.url);
const lib = require(job.client) as { PrismaClient: new (o: unknown) => any; Prisma: { dmmf: { datamodel: Datamodel } } };
interface Field { name: string; kind: "scalar" | "object" | "enum" | "unsupported"; type: string; isList: boolean; isRequired: boolean; isId: boolean; isUnique: boolean; hasDefaultValue: boolean; default?: unknown; relationFromFields?: string[]; relationToFields?: string[]; nativeType?: [string, string[]] | null; isUpdatedAt?: boolean }
interface Model { name: string; fields: Field[]; primaryKey: { name: string | null; fields: string[] } | null; uniqueIndexes?: { name: string | null; fields: string[] }[]; uniqueFields?: string[][] }
interface Datamodel { models: Model[]; enums: { name: string; values: { name: string }[] }[] }
// The full DMMF from Crashpad's generator; the client's runtime copy can lack required/unique/relation details.
const dmmfFile = `${job.client}/../dmmf/dmmf.json`;
const dm: Datamodel = fs.existsSync(dmmfFile) ? (JSON.parse(fs.readFileSync(dmmfFile, "utf8")) as Datamodel) : lib.Prisma.dmmf.datamodel;
const lowerFirst = (s: string) => s.charAt(0).toLowerCase() + s.slice(1);
const byProp = new Map(dm.models.map((m) => [lowerFirst(m.name), m]));
const byName = new Map(dm.models.map((m) => [m.name, m]));

type Log = { current: string[] | null; params?: string[] | null; sent?: string[]; dbErrors?: string[] };
function client(url: string, omit?: unknown, from: { PrismaClient: new (o: unknown) => any } = lib, at = job.client): { c: any; log: Log } {
  const log: Log = { current: null, params: null, sent: [], dbErrors: [] };
  if (job.adapter === "pg") installSentRecorder(at);
  // Connection settings, which every @prisma/adapter-pg version accepts (6.12 takes its argument as pool options, not a Pool).
  const connection = job.adapter === "pg" ? { adapter: new (createRequire(`${at}/index.js`)("@prisma/adapter-pg").PrismaPg)({ connectionString: url }) } : { datasources: { db: { url } } };
  // The project's static global omit, so results have the same shape as the application's.
  const c = new from.PrismaClient({ ...connection, log: [{ emit: "event", level: "query" }], ...(omit ? { omit } : {}) });
  c.$on("query", (e: { query: string; params?: string }) => {
    log.current?.push(e.query);
    log.params?.push(e.params ?? "");
  });
  return { c, log };
}

/**
 * Records each SQL text as pg sends it, into the running call's log (activeSent). Prisma's query
 * log leaves out a statement that fails, so this is the evidence for a call that errors. It
 * wraps pg.Client.prototype.query in this runner process (every pooled connection the adapter
 * opens is a pg.Client), so it works whatever the adapter's constructor accepts, and changes
 * nothing that's sent. If pg can't be found, failed statements simply have no evidence.
 */
let activeSent: string[] | null = null;
/** The database's own error messages for the running call (PostgreSQL names a missing column; older adapters don't pass it on). */
let activeDbErrors: string[] | null = null;
const recorded = new WeakSet<object>();
function installSentRecorder(at: string): void {
  try {
    const pg = createRequire(`${at}/index.js`)("pg") as { Client?: { prototype: { query: (...a: unknown[]) => unknown } } };
    const proto = pg.Client?.prototype;
    if (!proto || recorded.has(proto)) return;
    const query = proto.query;
    proto.query = function (this: unknown, q: unknown, ...rest: unknown[]) {
      const text = typeof q === "string" ? q : (q as { text?: string } | null)?.text;
      if (activeSent && typeof text === "string") {
        activeSent.push(text);
        if (activeSent.length > 50) activeSent.splice(0, activeSent.length - 50);
      }
      const res = query.call(this, q, ...rest) as { then?: (a: unknown, b: (e: unknown) => void) => unknown } | undefined;
      // Observe a rejection without changing it: the caller still gets the same promise and error.
      const sink = activeDbErrors;
      if (sink && res && typeof res.then === "function") {
        res.then(undefined, (e: unknown) => {
          const err = e as { code?: string; message?: string };
          sink.push(`${err.code ? `${err.code}: ` : ""}${String(err.message ?? e).slice(0, 300)}`);
        });
      }
      return res;
    };
    recorded.add(proto);
  } catch {
    /* no evidence for failed statements; execution is unaffected */
  }
}

// Fidelity (validation only): the project's own generated client (prisma-client emits TypeScript, loaded as ES modules).
const refLib = job.reference ? ((await import(path.join(job.reference.client, job.reference.entry))) as { PrismaClient: new (o: unknown) => any }) : null;

/** The reference client wrapped like the application's: an identity query extension with the recorded scope, and/or read replicas. */
function referenceSide(url: string, call: Call): { c: any; log: Log } {
  const side = client(url, call.omit, refLib!, job.reference!.client);
  let c = side.c;
  for (const ext of call.exts ?? []) {
    const query: Record<string, Record<string, (a: { args: unknown; query: (x: unknown) => unknown }) => unknown>> = {};
    for (const q of ext.query) {
      const ops = q.ops === "*" ? ["$allOperations"] : q.ops;
      const key = q.model === "*" ? "$allModels" : q.model;
      query[key] = { ...(query[key] ?? {}), ...Object.fromEntries(ops.map((o) => [o, ({ args, query: run }: { args: unknown; query: (x: unknown) => unknown }) => run(args)])) };
    }
    c = c.$extends({ query });
  }
  if (call.readReplicas) {
    const { readReplicas } = createRequire(`${job.reference!.client}/client.ts`)("@prisma/extension-read-replicas");
    const replica = client(url, call.omit, refLib!, job.reference!.client);
    // The replica's statements go to the same log.
    replica.c.$on("query", (e: { query: string; params?: string }) => {
      side.log.current?.push(e.query);
      side.log.params?.push(e.params ?? "");
    });
    c = c.$extends(readReplicas({ replicas: [replica.c] }));
  }
  return { c, log: side.log };
}

// ------------------------------------------------------------ inputs

const isMarker = (v: unknown): v is { $crashpad: string; n?: number; expr?: string; v?: string } => !!v && typeof v === "object" && typeof (v as Record<string, unknown>).$crashpad === "string";
const isRuntime = (v: unknown): v is { $crashpad: "runtime"; n: number; expr: string } => isMarker(v) && v.$crashpad === "runtime";

function plainValue(v: unknown): unknown {
  if (v && typeof v === "object" && typeof (v as { toFixed?: unknown }).toFixed === "function" && "d" in (v as object)) return String(v); // Decimal
  return v;
}

function show(v: unknown, field: string): string | null {
  if (v === null || v === undefined) return null;
  if (SENSITIVE.test(field)) return "[redacted]";
  if (v instanceof Date) return v.toISOString();
  if (v instanceof Uint8Array) return `bytes(${v.length})`;
  if (typeof v === "object") return JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? x.toString() : x));
  return String(v);
}

class Typer {
  used: Used[] = [];
  notes: string[] = [];
  private seq = 0;
  private sampled = new Map<string, unknown>();
  private tuples = new Map<string, Record<string, unknown> | null>();
  private c: any;
  constructor(c: any) {
    this.c = c;
  }

  private record(m: { n: number; expr: string }, at: string, value: unknown, source: Used["source"], basis: string): unknown {
    this.used.push({ n: m.n, expr: m.expr, at, value: show(value, basis), source, basis });
    return value;
  }

  private field(model: Model, name: string): Field | undefined {
    return model.fields.find((f) => f.name === name);
  }

  private generated(model: Model, f: Field, unique: boolean): unknown {
    const n = ++this.seq;
    if (f.kind === "enum") {
      const e = dm.enums.find((x) => x.name === f.type);
      if (!e?.values.length) throw new Untypable(`no values for enum ${f.type}`);
      return e.values[0]!.name;
    }
    const native = f.nativeType?.[0];
    switch (f.type) {
      case "String":
        if (native === "Uuid" || /uuid/i.test(JSON.stringify(f.default ?? ""))) return randomUUID();
        return unique ? `crashpad-${model.name.toLowerCase()}-${f.name.toLowerCase()}-${randomUUID().slice(0, 8)}` : `crashpad-${n}`;
      case "Int": return unique ? 900_000_000 + Math.floor(Math.random() * 90_000_000) : 1;
      case "BigInt": return BigInt(unique ? 900_000_000 + Math.floor(Math.random() * 90_000_000) : 1);
      case "Float": return 1.5;
      case "Decimal": return "1.5";
      case "Boolean": return true;
      case "DateTime": return new Date("2026-01-01T00:00:00.000Z");
      case "Json": return {};
      case "Bytes": return new Uint8Array([1]);
    }
    throw new Untypable(`field ${model.name}.${f.name} has type ${f.type}`);
  }

  /**
   * One element of a list column (String[] …): the first element of a row whose list isn't empty,
   * or a generated value of the element type when no row has one. Never the whole list.
   */
  private async listElement(model: Model, f: Field, m: { n: number; expr: string }, at: string): Promise<unknown> {
    const enumLit = this.enumLiteral(f, m.expr);
    if (enumLit !== null) return this.record(m, at, enumLit, "literal", `${f.type}.${enumLit} from the source`);
    const key = `${model.name}.${f.name}[]`;
    if (!this.sampled.has(key)) {
      const row = await this.c[lowerFirst(model.name)].findFirst({ select: { [f.name]: true }, where: { [f.name]: { isEmpty: false } } });
      const list = row?.[f.name];
      this.sampled.set(key, Array.isArray(list) && list.length ? plainValue(list[0]) : undefined);
    }
    const v = this.sampled.get(key);
    if (v === undefined || v === null) return this.record(m, at, this.generated(model, { ...f, isList: false }, false), "generated", `an element of ${model.name}.${f.name} (no row has one)`);
    return this.record(m, at, v, "sampled-from-data", `an element of ${model.name}.${f.name}`);
  }

  /** An existing value of model.field in the input database, or a generated one when there is none. */
  private async sample(model: Model, f: Field, m: { n: number; expr: string }, at: string): Promise<unknown> {
    const enumLit = this.enumLiteral(f, m.expr);
    if (enumLit !== null) return this.record(m, at, enumLit, "literal", `${f.type}.${enumLit} from the source`);
    const key = `${model.name}.${f.name}`;
    let v = this.sampled.get(key);
    if (!this.sampled.has(key)) {
      const orderable = !f.isList && !["Json", "Bytes"].includes(f.type);
      const row = await this.c[lowerFirst(model.name)].findFirst({ select: { [f.name]: true }, ...(f.isRequired ? {} : { where: { [f.name]: { not: null } } }), ...(orderable ? { orderBy: { [f.name]: "asc" } } : {}) });
      v = row ? plainValue(row[f.name]) : undefined;
      this.sampled.set(key, v);
    }
    if (v === undefined || v === null) return this.record(m, at, this.generated(model, f, false), "generated", `${key} (no row has a value)`);
    return this.record(m, at, v, "sampled-from-data", key);
  }

  /**
   * Values for several runtime fields of one filter, taken from ONE row, so they belong together
   * (id and organisationId of the same record). The row also satisfies the filter's static
   * equalities at that level. Null when no row has all of them.
   */
  private async correlated(model: Model, fields: Field[], literals: Record<string, unknown>): Promise<Record<string, unknown> | null> {
    const key = `${model.name}.(${fields.map((f) => f.name).join(",")})|${JSON.stringify(literals)}`;
    if (this.tuples.has(key)) return this.tuples.get(key)!;
    const where: Record<string, unknown> = { ...literals };
    for (const f of fields) if (!f.isRequired) where[f.name] = { not: null };
    const orderable = fields.find((f) => !f.isList && !["Json", "Bytes"].includes(f.type));
    const row = await this.c[lowerFirst(model.name)].findFirst({ select: Object.fromEntries(fields.map((f) => [f.name, true])), where, ...(orderable ? { orderBy: { [orderable.name]: "asc" } } : {}) });
    const out = row ? Object.fromEntries(fields.map((f) => [f.name, plainValue(row[f.name])])) : null;
    this.tuples.set(key, out);
    return out;
  }

  /** Runtime equality fields at one filter level that can come from one row, and the level's static equalities. */
  private correlatable(model: Model, w: Record<string, unknown>): { fields: Field[]; literals: Record<string, unknown> } {
    const fields: Field[] = [];
    const literals: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(w)) {
      const f = this.field(model, k);
      if (!f || (f.kind !== "scalar" && f.kind !== "enum") || f.isList || ["Json", "Bytes"].includes(f.type)) continue;
      const m = isRuntime(v) ? v : v && typeof v === "object" && !Array.isArray(v) && Object.keys(v).length === 1 && isRuntime((v as Record<string, unknown>).equals) ? ((v as Record<string, unknown>).equals as { n: number; expr: string }) : null;
      if (m) {
        const lit = this.enumLiteral(f, m.expr);
        if (lit !== null) literals[k] = lit;
        else fields.push(f);
        continue;
      }
      const plain = v && typeof v === "object" && !Array.isArray(v) && Object.keys(v).length === 1 && "equals" in v ? (v as Record<string, unknown>).equals : v;
      if (typeof plain === "string" || typeof plain === "number" || typeof plain === "boolean") literals[k] = plain;
    }
    return { fields, literals };
  }

  private enumLiteral(f: Field, expr: string): string | null {
    if (f.kind !== "enum") return null;
    const hit = new RegExp(`(^|\\.)${f.type}\\.([A-Za-z_][\\w]*)$`).exec(expr);
    if (!hit) return null;
    const e = dm.enums.find((x) => x.name === f.type);
    return e?.values.some((x) => x.name === hit[2]) ? hit[2]! : null;
  }

  /** A value to write into model.field: a referenced key for foreign keys, a fresh value for unique fields. */
  private async writeValue(model: Model, f: Field, m: { n: number; expr: string }, at: string): Promise<unknown> {
    const enumLit = this.enumLiteral(f, m.expr);
    if (enumLit !== null) return this.record(m, at, enumLit, "literal", `${f.type}.${enumLit} from the source`);
    const rel = model.fields.find((r) => r.kind === "object" && r.relationFromFields?.includes(f.name));
    if (rel) {
      const target = byName.get(rel.type)!;
      const idx = rel.relationFromFields!.indexOf(f.name);
      const tf = this.field(target, rel.relationToFields![idx]!);
      const oneToOne = f.isUnique || (model.uniqueFields ?? []).some((u) => u.length === 1 && u[0] === f.name);
      const back = oneToOne ? target.fields.find((x) => x.kind === "object" && x.type === model.name && !x.isList && (x as Field & { relationName?: string }).relationName === (rel as Field & { relationName?: string }).relationName) : undefined;
      if (tf && back) {
        // One-to-one: a referenced row that isn't linked yet, so the write doesn't collide with an existing link.
        const row = await this.c[lowerFirst(target.name)].findFirst({ select: { [tf.name]: true }, where: { [back.name]: { is: null } }, orderBy: { [tf.name]: "asc" } });
        if (row) return this.record(m, at, plainValue(row[tf.name]), "sampled-from-data", `${target.name}.${tf.name} (a row not yet linked from ${model.name}.${f.name})`);
      }
      if (tf) return this.sample(target, tf, m, at);
    }
    const unique = f.isId || f.isUnique || (model.uniqueFields ?? []).some((u) => u.includes(f.name));
    const v = this.generated(model, f, unique);
    if (f.isList) return this.record(m, at, [v], "generated", `${model.name}.${f.name}`);
    return this.record(m, at, v, "generated", `${model.name}.${f.name}`);
  }

  private jsonContent(v: unknown, at: string, basis: string): unknown {
    if (isRuntime(v)) return this.record(v, at, `crashpad-${++this.seq}`, "generated", `value inside the Json field ${basis}`);
    return this.decode(v, at, (x, p) => this.jsonContent(x, p, basis));
  }

  private literalOnly(v: unknown, at: string): unknown {
    if (isRuntime(v)) throw new Untypable(`${at} is only known at runtime (${v.expr})`);
    return this.decode(v, at, (x, p) => this.literalOnly(x, p));
  }

  private decode(v: unknown, at: string, inner: (x: unknown, at: string) => unknown): unknown {
    if (isMarker(v) && v.$crashpad === "bigint") return BigInt(v.v!);
    if (Array.isArray(v)) return v.map((x, i) => inner(x, `${at}[${i}]`));
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, inner(x, `${at}.${k}`)]));
    return v;
  }

  async top(model: Model, action: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(args)) {
      const at = k;
      if (isRuntime(v) && !["take", "skip"].includes(k)) throw new Untypable(`the whole ${k} argument is only known at runtime (${v.expr})`);
      switch (k) {
        case "where":
        case "cursor":
          out[k] = await this.where(model, v, at);
          break;
        case "data":
          if (/^createMany/.test(action)) out[k] = Array.isArray(v) ? await Promise.all(v.map((x, i) => this.data(model, x, `${at}[${i}]`, "create"))) : await this.data(model, v, at, "create");
          else out[k] = await this.data(model, v, at, action.startsWith("create") ? "create" : "update");
          break;
        case "create":
          out[k] = await this.data(model, v, at, "create");
          break;
        case "update":
          out[k] = await this.data(model, v, at, "update");
          break;
        case "select":
        case "include":
        case "omit":
          out[k] = await this.selection(model, v, at);
          break;
        case "orderBy":
          out[k] = await this.orderBy(model, v, at);
          break;
        case "take":
        case "skip":
          if (isRuntime(v)) {
            out[k] = this.record(v, at, k === "take" ? 10 : 0, "default", `${k} (runtime value; Crashpad uses ${k === "take" ? 10 : 0})`);
          } else out[k] = this.literalOnly(v, at);
          break;
        default:
          out[k] = this.literalOnly(v, at);
      }
    }
    return out;
  }

  private async where(model: Model, w: unknown, at: string): Promise<unknown> {
    if (w === null || w === undefined) return w;
    if (isRuntime(w)) throw new Untypable(`${at} is a whole filter only known at runtime (${w.expr})`);
    if (typeof w !== "object" || Array.isArray(w)) return this.literalOnly(w, at);
    const out: Record<string, unknown> = {};
    // Two or more runtime equality fields at this level: one row's values, not unrelated ones.
    const corr = this.correlatable(model, w as Record<string, unknown>);
    const tuple = corr.fields.length >= 2 ? await this.correlated(model, corr.fields, corr.literals) : null;
    if (corr.fields.length >= 2 && !tuple) this.notes.push(`no row of ${model.name} has ${corr.fields.map((f) => f.name).join(", ")}${Object.keys(corr.literals).length ? ` with ${JSON.stringify(corr.literals)}` : ""}; their values at ${at} were sampled separately and may not belong together`);
    const names = corr.fields.map((f) => f.name).join(", ");
    for (const [k, v] of Object.entries(w)) {
      const p = `${at}.${k}`;
      if (tuple && k in tuple && corr.fields.some((f) => f.name === k)) {
        const val = tuple[k];
        const m = isRuntime(v) ? v : ((v as Record<string, unknown>).equals as { n: number; expr: string });
        const recorded = val === null || val === undefined ? this.record(m, p, val, "generated", `${model.name}.${k} (null in the sampled row)`) : this.record(m, p, val, "sampled-from-data", `${model.name}.${k}, from one row with ${names}${Object.keys(corr.literals).length ? ` where ${JSON.stringify(corr.literals)}` : ""}`);
        out[k] = isRuntime(v) ? recorded : { equals: recorded };
        continue;
      }
      if (k === "AND" || k === "OR" || k === "NOT") {
        out[k] = Array.isArray(v) ? await Promise.all(v.map((x, i) => this.where(model, x, `${p}[${i}]`))) : await this.where(model, v, p);
        continue;
      }
      const f = this.field(model, k);
      if (f && (f.kind === "scalar" || f.kind === "enum")) {
        out[k] = await this.filter(model, f, v, p);
        continue;
      }
      if (f && f.kind === "object") {
        const target = byName.get(f.type)!;
        if (v && typeof v === "object" && !isRuntime(v) && Object.keys(v).some((x) => ["some", "every", "none", "is", "isNot"].includes(x))) {
          const o: Record<string, unknown> = {};
          for (const [op, x] of Object.entries(v)) o[op] = await this.where(target, x, `${p}.${op}`);
          out[k] = o;
        } else out[k] = await this.where(target, v, p);
        continue;
      }
      const compound = this.compound(model, k);
      if (compound && v && typeof v === "object" && !isRuntime(v)) {
        const o: Record<string, unknown> = {};
        const cc = this.correlatable(model, v as Record<string, unknown>);
        const ct = cc.fields.length >= 2 ? await this.correlated(model, cc.fields, cc.literals) : null;
        for (const [fk, x] of Object.entries(v)) {
          const cf = this.field(model, fk);
          if (ct && cf && isRuntime(x) && fk in ct && ct[fk] !== null && ct[fk] !== undefined) {
            o[fk] = this.record(x, `${p}.${fk}`, ct[fk], "sampled-from-data", `${model.name}.${fk}, from one row with ${cc.fields.map((f) => f.name).join(", ")} (compound key ${k})`);
            continue;
          }
          o[fk] = cf && isRuntime(x) ? await this.sample(model, cf, x, `${p}.${fk}`) : this.literalOnly(x, `${p}.${fk}`);
        }
        out[k] = o;
        continue;
      }
      out[k] = this.literalOnly(v, p);
    }
    return out;
  }

  private compound(model: Model, key: string): string[] | null {
    const all = [...(model.primaryKey ? [model.primaryKey] : []), ...(model.uniqueIndexes ?? [])];
    for (const u of all) if ((u.name ?? u.fields.join("_")) === key) return u.fields;
    return null;
  }

  private async filter(model: Model, f: Field, v: unknown, at: string): Promise<unknown> {
    if (isRuntime(v)) {
      if (f.type === "Json") throw new Untypable(`${at} compares a Json field with a runtime value`);
      return this.sample(model, f, v, at);
    }
    if (v === null || typeof v !== "object" || Array.isArray(v) || isMarker(v)) return this.literalOnly(v, at);
    const out: Record<string, unknown> = {};
    for (const [op, x] of Object.entries(v)) {
      const p = `${at}.${op}`;
      if (!isRuntime(x) && !(Array.isArray(x) && x.some(isRuntime)) && !(op === "not" && x && typeof x === "object")) {
        out[op] = this.literalOnly(x, p);
        continue;
      }
      switch (op) {
        case "equals":
        case "lt":
        case "lte":
        case "gt":
        case "gte":
        case "contains":
        case "startsWith":
        case "endsWith":
          if (f.type === "Json") throw new Untypable(`${p} uses a runtime value in a Json filter`);
          if (["contains", "startsWith", "endsWith"].includes(op) && f.type !== "String") throw new Untypable(`${p} on a ${f.type} field`);
          out[op] = await this.sample(model, f, x as { n: number; expr: string }, p);
          break;
        case "not":
          out[op] = isRuntime(x) ? await this.sample(model, f, x, p) : await this.filter(model, f, x, p);
          break;
        case "in":
        case "notIn":
          if (isRuntime(x)) out[op] = [await this.sample(model, f, x, p)];
          else out[op] = await Promise.all((x as unknown[]).map((e, i) => (isRuntime(e) ? this.sample(model, f, e, `${p}[${i}]`) : this.literalOnly(e, `${p}[${i}]`))));
          break;
        case "has":
          if (!f.isList) throw new Untypable(`${p} on a field that isn't a list`);
          out[op] = await this.listElement(model, f, x as { n: number; expr: string }, p);
          break;
        case "hasSome":
        case "hasEvery":
          if (!f.isList) throw new Untypable(`${p} on a field that isn't a list`);
          // A whole runtime list becomes a one-element list; each runtime element is one element of the column.
          out[op] = isRuntime(x) ? [await this.listElement(model, f, x, `${p}[0]`)] : await Promise.all((x as unknown[]).map(async (e, i) => (isRuntime(e) ? await this.listElement(model, f, e, `${p}[${i}]`) : this.literalOnly(e, `${p}[${i}]`))));
          break;
        case "mode":
          out[op] = this.record(x as { n: number; expr: string }, p, "default", "default", "mode (runtime value; Crashpad uses default)");
          break;
        default:
          throw new Untypable(`${p}: Crashpad doesn't choose runtime values for the ${op} filter`);
      }
    }
    return out;
  }

  private async data(model: Model, d: unknown, at: string, mode: "create" | "update"): Promise<unknown> {
    if (isRuntime(d)) throw new Untypable(`${at} is a whole data object only known at runtime (${d.expr})`);
    if (Array.isArray(d)) return Promise.all(d.map((x, i) => this.data(model, x, `${at}[${i}]`, mode)));
    if (!d || typeof d !== "object") return this.literalOnly(d, at);
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(d)) {
      const p = `${at}.${k}`;
      const f = this.field(model, k);
      if (f && f.type === "Json" && !isRuntime(v)) {
        // Values inside a Json document don't change the SQL; Crashpad fills them with generated strings.
        out[k] = this.jsonContent(v, p, `${model.name}.${f.name}`);
        continue;
      }
      if (f && (f.kind === "scalar" || f.kind === "enum")) {
        if (isRuntime(v)) out[k] = await this.writeValue(model, f, v, p);
        else if (v && typeof v === "object" && !Array.isArray(v) && !isMarker(v) && f.type !== "Json") {
          // Atomic updates and list operations: { increment: n }, { set: […] }, { push: x }.
          const o: Record<string, unknown> = {};
          for (const [op, x] of Object.entries(v)) {
            if (!isRuntime(x)) o[op] = this.literalOnly(x, `${p}.${op}`);
            else if (["increment", "decrement", "multiply", "divide"].includes(op)) o[op] = this.record(x, `${p}.${op}`, f.type === "BigInt" ? 1n : f.type === "Decimal" ? "1" : 1, "default", `${model.name}.${f.name} ${op} (runtime value; Crashpad uses 1)`);
            else if (op === "set" || op === "push") o[op] = await this.writeValue(model, op === "push" ? { ...f, isList: false } : f, x, `${p}.${op}`);
            else throw new Untypable(`${p}.${op} is only known at runtime`);
          }
          out[k] = o;
        } else out[k] = this.literalOnly(v, p);
        continue;
      }
      if (f && f.kind === "object") {
        out[k] = await this.nested(byName.get(f.type)!, v, p);
        continue;
      }
      out[k] = this.literalOnly(v, p);
    }
    return out;
  }

  private async nested(target: Model, v: unknown, at: string): Promise<unknown> {
    if (isRuntime(v) || !v || typeof v !== "object" || Array.isArray(v)) {
      if (isRuntime(v)) throw new Untypable(`${at} is a nested write only known at runtime (${v.expr})`);
      return this.literalOnly(v, at);
    }
    const out: Record<string, unknown> = {};
    const each = async (x: unknown, p: string, fn: (y: unknown, q: string) => Promise<unknown>) => (Array.isArray(x) ? Promise.all(x.map((y, i) => fn(y, `${p}[${i}]`))) : fn(x, p));
    for (const [op, x] of Object.entries(v)) {
      const p = `${at}.${op}`;
      switch (op) {
        case "create":
          out[op] = await each(x, p, (y, q) => this.data(target, y, q, "create"));
          break;
        case "createMany": {
          const o = x as Record<string, unknown>;
          out[op] = { ...o, data: await each(o.data, `${p}.data`, (y, q) => this.data(target, y, q, "create")) };
          break;
        }
        case "connect":
        case "set":
        case "disconnect":
        case "delete":
          out[op] = typeof x === "boolean" ? x : await each(x, p, (y, q) => this.where(target, y, q));
          break;
        case "deleteMany":
          out[op] = await each(x, p, (y, q) => this.where(target, y, q));
          break;
        case "connectOrCreate":
          out[op] = await each(x, p, async (y, q) => ({ where: await this.where(target, (y as Record<string, unknown>).where, `${q}.where`), create: await this.data(target, (y as Record<string, unknown>).create, `${q}.create`, "create") }));
          break;
        case "update":
        case "updateMany":
          out[op] = await each(x, p, async (y, q) => {
            const o = y as Record<string, unknown>;
            if (o && typeof o === "object" && "data" in o) return { ...(o.where !== undefined ? { where: await this.where(target, o.where, `${q}.where`) } : {}), data: await this.data(target, o.data, `${q}.data`, "update") };
            return this.data(target, y, q, "update");
          });
          break;
        case "upsert":
          out[op] = await each(x, p, async (y, q) => {
            const o = y as Record<string, unknown>;
            return { ...(o.where !== undefined ? { where: await this.where(target, o.where, `${q}.where`) } : {}), create: await this.data(target, o.create, `${q}.create`, "create"), update: await this.data(target, o.update, `${q}.update`, "update") };
          });
          break;
        default:
          out[op] = this.literalOnly(x, p);
      }
    }
    return out;
  }

  private async selection(model: Model, sel: unknown, at: string): Promise<unknown> {
    if (isRuntime(sel)) throw new Untypable(`${at} is a selection only known at runtime (${sel.expr})`);
    if (!sel || typeof sel !== "object" || Array.isArray(sel)) return this.literalOnly(sel, at);
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(sel)) {
      const p = `${at}.${k}`;
      if (isRuntime(v)) throw new Untypable(`${p} is only known at runtime (${v.expr})`);
      const f = this.field(model, k);
      if (k === "_count" && v && typeof v === "object") {
        const s = (v as Record<string, unknown>).select;
        if (s && typeof s === "object") {
          const o: Record<string, unknown> = {};
          for (const [rk, rv] of Object.entries(s)) {
            const rf = this.field(model, rk);
            o[rk] = rf?.kind === "object" && rv && typeof rv === "object" && !isRuntime(rv) ? { ...(rv as object), ...((rv as Record<string, unknown>).where !== undefined ? { where: await this.where(byName.get(rf.type)!, (rv as Record<string, unknown>).where, `${p}.select.${rk}.where`) } : {}) } : this.literalOnly(rv, `${p}.select.${rk}`);
          }
          out[k] = { ...(v as object), select: o };
        } else out[k] = this.literalOnly(v, p);
        continue;
      }
      if (f?.kind === "object" && v && typeof v === "object") {
        out[k] = await this.top(byName.get(f.type)!, "findMany", v as Record<string, unknown>);
        continue;
      }
      out[k] = this.literalOnly(v, p);
    }
    return out;
  }

  private async orderBy(model: Model, o: unknown, at: string): Promise<unknown> {
    if (Array.isArray(o)) return Promise.all(o.map((x, i) => this.orderBy(model, x, `${at}[${i}]`)));
    if (isRuntime(o)) throw new Untypable(`${at} is an ordering only known at runtime (${o.expr})`);
    if (!o || typeof o !== "object") return this.literalOnly(o, at);
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(o)) {
      const p = `${at}.${k}`;
      const f = this.field(model, k);
      if (isRuntime(v)) {
        if (!f) throw new Untypable(`${p} is only known at runtime (${v.expr})`);
        out[k] = this.record(v, p, "asc", "default", `${model.name}.${k} direction (runtime value; Crashpad uses asc)`);
      } else if (f?.kind === "object" && v && typeof v === "object") out[k] = await this.orderBy(byName.get(f.type)!, v, p);
      else if (v && typeof v === "object" && !Array.isArray(v)) {
        const s: Record<string, unknown> = {};
        for (const [sk, sv] of Object.entries(v)) s[sk] = isRuntime(sv) && sk === "sort" ? this.record(sv, `${p}.sort`, "asc", "default", "sort direction (runtime value; Crashpad uses asc)") : this.literalOnly(sv, `${p}.${sk}`);
        out[k] = s;
      } else out[k] = this.literalOnly(v, p);
    }
    return out;
  }
}

// ------------------------------------------------------------ execution

function normalize(v: unknown): unknown {
  if (v === null || v === undefined) return null;
  if (typeof v === "bigint") return `${v}n`;
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? "Invalid Date" : v.toISOString();
  if (v instanceof Uint8Array) return `base64:${Buffer.from(v).toString("base64")}`;
  if (Array.isArray(v)) return v.map(normalize);
  if (typeof v === "object") {
    if (typeof (v as { toFixed?: unknown }).toFixed === "function" && "d" in (v as object)) return `decimal:${String(v)}`;
    return Object.fromEntries(Object.entries(v as object).map(([k, x]) => [k, normalize(x)]));
  }
  return v;
}

function dbCode(e: any): string | null {
  const m = typeof e?.meta?.code === "string" ? e.meta.code : /Code: `?([0-9A-Z]{5})`?/.exec(String(e?.message ?? ""))?.[1] ?? /\b(SQLSTATE|code)[ :]+([0-9A-Z]{5})\b/.exec(String(e?.message ?? ""))?.[2];
  return m ?? null;
}

async function exec(side: { c: any; log: Log }, call: Call, args: unknown): Promise<Run> {
  const started = Date.now();
  if (Date.now() > job.deadline) return { status: "not-run", sql: [], durationMs: 0 };
  const statements: string[] = [];
  const paramList: string[] = [];
  let mark = 0;
  let end = -1;
  side.log.current = statements;
  activeSent = side.log.sent ?? null;
  activeDbErrors = side.log.dbErrors ?? null;
  const sentAt = side.log.sent?.length ?? 0;
  const dbErrAt = side.log.dbErrors?.length ?? 0;
  if (job.mode === "fidelity") side.log.params = paramList;
  try {
    await side.c.$transaction(
      async (tx: any) => {
        if (call.category === "read") await tx.$executeRawUnsafe("SET TRANSACTION READ ONLY");
        await tx.$executeRawUnsafe(`SET LOCAL statement_timeout = ${Math.max(1, Math.floor(job.statementTimeoutMs))}`);
        let lost: string | undefined;
        try {
          mark = (await logSync(tx, statements)) + 1;
        } catch (e) {
          if (!(e instanceof CaptureIncomplete)) throw e;
          lost = e.message;
          mark = statements.length;
        }
        const r = await tx[call.model][call.action](structuredClone(args));
        try {
          end = await logSync(tx, statements);
        } catch (e) {
          if (!(e instanceof CaptureIncomplete)) throw e;
          lost ??= e.message;
        }
        if (call.category !== "write") throw new Rollback(r, undefined, undefined, lost);
        // Without a complete log the written tables are unknown: an empty list would read as "wrote nothing".
        if (lost || end < 0) throw new Rollback(r, undefined, undefined, lost ?? "the statement log for this call is incomplete");
        await tx.$executeRawUnsafe("SET CONSTRAINTS ALL IMMEDIATE");
        const state: Record<string, string[]> = {};
        for (const t of writtenTables(statements.slice(mark, end))) {
          const rows = (await tx.$queryRawUnsafe(`SELECT row_to_json(t)::text AS j FROM ${t} t LIMIT ${job.maxRows + 1}`)) as { j: string }[];
          if (rows.length > job.maxRows) throw new Rollback(r, undefined, `${t} holds more than ${job.maxRows} rows`);
          state[t] = rows.map((x) => x.j).sort();
        }
        // A write of the call that the log shows only after the end marker was logged out of order.
        try {
          await logSync(tx, statements);
        } catch (e) {
          if (!(e instanceof CaptureIncomplete)) throw e;
          throw new Rollback(r, undefined, undefined, e.message);
        }
        const late = lateWrites(statements, end);
        if (late.length) throw new Rollback(r, undefined, undefined, `Prisma's query log showed ${late.length} write statement(s) of this call after it had finished, so the tables it wrote aren't reliably known`);
        throw new Rollback(r, state);
      },
      { maxWait: 10_000, timeout: job.statementTimeoutMs * 4 + 5_000 },
    );
    return { status: "error", error: { code: null, name: "internal", message: "the transaction committed instead of rolling back" }, sql: statements.slice(mark), durationMs: Date.now() - started };
  } catch (e) {
    const keep = (s: string) => !/^(BEGIN|COMMIT|ROLLBACK)\b/i.test(s.trim()) && !/^SET CONSTRAINTS ALL IMMEDIATE$/.test(s.trim()) && !isSyncMarker(s);
    const idx = statements.map((_s, i) => i).slice(mark, end < 0 ? undefined : end).filter((i) => keep(statements[i]!));
    const sql = idx.map((i) => statements[i]!);
    const params = job.mode === "fidelity" ? { params: idx.map((i) => paramList[i] ?? "") } : {};
    if (e instanceof Rollback) {
      const value = normalize(e.value);
      if (Array.isArray(value) && value.length > job.maxRows) return { status: "truncated", sql, durationMs: Date.now() - started };
      if (JSON.stringify(value).length > 4_000_000) return { status: "truncated", sql, durationMs: Date.now() - started };
      return { status: "ok", result: value, sql, ...params, ...(e.state ? { state: e.state } : {}), ...(e.stateSkipped ? { stateSkipped: e.stateSkipped } : {}), ...(e.captureIncomplete ? { captureIncomplete: e.captureIncomplete } : {}), durationMs: Date.now() - started };
    }
    const err = e as { name?: string; code?: string; message?: string };
    const message = String(err.message ?? e).replace(/\s+/g, " ").trim().slice(0, 1200);
    if (err.name === "PrismaClientValidationError") return { status: "invalid", error: { code: null, name: "PrismaClientValidationError", message }, sql, durationMs: Date.now() - started };
    const code = dbCode(e);
    const timeout = code === "57014" || err.code === "P2028" || /statement timeout/i.test(message);
    // The statement that failed, as sent (Prisma's query log leaves it out): the last one sent after the call's marker.
    const sent = (side.log.sent ?? []).slice(sentAt).filter((s) => !/^(BEGIN|COMMIT|ROLLBACK)\b|crashpad_sync_|^SET (TRANSACTION|LOCAL|CONSTRAINTS)/i.test(s.trim()));
    const dbErr = (side.log.dbErrors ?? []).slice(dbErrAt);
    const failedSql = { ...(sent.length ? { failedStatement: sent[sent.length - 1]! } : {}), ...(dbErr.length ? { databaseError: dbErr[dbErr.length - 1]! } : {}) };
    return { status: timeout ? "timeout" : "error", error: { code, name: err.code ?? err.name ?? "error", message }, sql, ...failedSql, durationMs: Date.now() - started };
  } finally {
    side.log.current = null;
    side.log.params = null;
    activeSent = null;
    activeDbErrors = null;
  }
}

async function main(): Promise<void> {
  const clients = new Map<string, ReturnType<typeof client>>();
  const sideFor = (url: string, omit: unknown) => {
    const k = `${url}\u0000${omit ? JSON.stringify(omit) : ""}`;
    if (!clients.has(k)) clients.set(k, client(url, omit));
    return clients.get(k)!;
  };
  const inputs = sideFor(job.mode === "compare" || job.mode === "fidelity" ? job.baseUrl! : job.candUrl, undefined);
  const refs = new Map<string, ReturnType<typeof referenceSide>>();
  const refFor = (call: Call) => {
    const k = JSON.stringify([call.omit ?? null, call.exts ?? null, !!call.readReplicas]);
    if (!refs.has(k)) refs.set(k, referenceSide(job.baseUrl!, call));
    return refs.get(k)!;
  };
  const results: Outcome[] = [];
  try {
    for (const call of job.calls) {
      const cand = sideFor(job.candUrl, call.omit);
      const base = job.baseUrl ? sideFor(job.baseUrl, call.omit) : null;
      const model = byProp.get(call.model);
      if (!model) {
        results.push({ id: call.id, status: "unsupported", reason: `the schema has no model for client property ${call.model}` });
        continue;
      }
      const typer = new Typer(inputs.c);
      let args: unknown;
      try {
        args = await typer.top(model, call.action, (call.args ?? {}) as Record<string, unknown>);
      } catch (e) {
        if (e instanceof Untypable) {
          results.push({ id: call.id, status: "unsupported", reason: `runtime inputs can't be chosen: ${e.message}` });
          continue;
        }
        results.push({ id: call.id, status: "unsupported", reason: `choosing inputs failed: ${String((e as Error).message ?? e).replace(/\s+/g, " ").slice(0, 300)}` });
        continue;
      }
      if (job.mode === "fidelity") {
        // Same inputs, same database: Crashpad's client, the project's own client, Crashpad's again (to find volatile values).
        const a1 = await exec(base!, call, args);
        const r1 = await exec(refFor(call), call, args);
        const a2 = await exec(base!, call, args);
        results.push({ id: call.id, status: "ran", inputs: typer.used, notes: typer.notes, b1: a1, c1: r1, b2: a2 });
        continue;
      }
      if (job.mode === "candidate-only") {
        results.push({ id: call.id, status: "ran", inputs: typer.used, notes: typer.notes, c1: await exec(cand, call, args) });
        continue;
      }
      const b1 = await exec(base!, call, args);
      if (b1.status !== "ok") {
        results.push({ id: call.id, status: "ran", inputs: typer.used, notes: typer.notes, b1, c1: { status: "not-run", sql: [], durationMs: 0 } });
        continue;
      }
      const c1 = await exec(cand, call, args);
      const b2 = c1.status === "ok" ? await exec(base!, call, args) : undefined;
      results.push({ id: call.id, status: "ran", inputs: typer.used, notes: typer.notes, b1, c1, ...(b2 ? { b2 } : {}) });
    }
  } finally {
    for (const s of clients.values()) await s.c.$disconnect().catch(() => {});
    for (const s of refs.values()) await s.c.$disconnect().catch(() => {});
  }
  fs.writeFileSync(process.argv[3]!, JSON.stringify({ results }, (_k, v) => (typeof v === "bigint" ? `${v}n` : v)));
}

main().catch((e) => {
  fs.writeFileSync(process.argv[3]!, JSON.stringify({ error: String((e as Error)?.stack ?? e).slice(0, 2000) }));
  process.exitCode = 1;
});
