import type { AstNode, ParsedModule } from "./modules.ts";

/**
 * A deliberately small evaluator for query-builder expressions. It evaluates literals,
 * constants, object/array literals, template strings, and calls to Crashpad's OWN copies
 * of the builder libraries (Kysely, Drizzle). It never calls application functions: a
 * call to anything that isn't a library value throws `Unsupported`. Values that are only
 * known at runtime (function parameters, request data, mutable variables) become
 * `Runtime` values; when passed to a library they become `Placeholder` objects, which
 * the library turns into bound parameters that Crashpad then reports as runtime inputs.
 */

export class Unsupported extends Error {
  override name = "Unsupported";
}

/** A value only known at runtime. `expr` is its source text. */
export class Runtime {
  readonly expr: string;
  constructor(expr: string) {
    this.expr = expr;
  }
}

/** What a Runtime value becomes when handed to a library: an opaque parameter value. */
export class Placeholder {
  readonly id: number;
  readonly expr: string;
  constructor(id: number, expr: string) {
    this.id = id;
    this.expr = expr;
  }
  get token(): string {
    return `__crashpad_runtime_${this.id}__`;
  }
  toString(): string {
    return this.token;
  }
  toJSON(): string {
    return this.token;
  }
  toISOString(): string {
    return this.token;
  }
  valueOf(): string {
    return this.token;
  }
}

/** Marks values produced by the libraries so their methods may be called. */
export const LIB = Symbol("crashpad-library-value");

const BLOCKED_PROPS = new Set(["constructor", "__proto__", "prototype", "call", "apply", "bind", "eval", "Function", "require", "process", "global", "globalThis"]);
const STRING_METHODS = new Set(["trim", "toLowerCase", "toUpperCase", "replace", "replaceAll", "split", "startsWith", "endsWith", "includes", "slice", "padStart", "padEnd", "concat"]);
const ARRAY_METHODS = new Set(["join", "concat", "slice", "includes", "indexOf", "map", "filter", "flat", "at"]);

export interface Scope {
  vars: Map<string, ScopeBinding>;
  parent: Scope | null;
}

export type ScopeBinding =
  | { kind: "value"; value: unknown }
  /** A const declaration, evaluated lazily in its own scope. */
  | { kind: "const"; init: AstNode; scope: Scope; module: ParsedModule; cache?: { v: unknown } }
  /** A parameter, a `let`/`var` that is reassigned, a loop variable: unknown until runtime. */
  | { kind: "runtime"; name: string };

export interface Host {
  /** Resolve a name not bound in any lexical scope: module top level, imports, libraries. */
  resolveFree(module: ParsedModule, name: string): unknown;
  /** Whether a value comes from a library (its methods may be called). */
  isLibrary(v: unknown): boolean;
  placeholders: Placeholder[];
}

export function text(m: ParsedModule, n: AstNode): string {
  const t = m.text.slice(n.start ?? 0, n.end ?? 0).replace(/\s+/g, " ").trim();
  return t.length > 120 ? `${t.slice(0, 117)}...` : t;
}

export function lookup(scope: Scope | null, name: string): ScopeBinding | null {
  for (let s = scope; s; s = s.parent) {
    const b = s.vars.get(name);
    if (b) return b;
  }
  return null;
}

const DEPTH_LIMIT = 200;

export class Interpreter {
  private host: Host;
  private depth = 0;
  /**
   * Calls to application code evaluate to runtime values instead of failing. Used for Prisma
   * model-call arguments, where a call's result is plain data: Crashpad later refuses a runtime
   * value anywhere it could change the query's shape (a whole filter, selection, data object).
   */
  opaqueCalls = false;
  /**
   * Fork mode (Prisma arguments): a runtime choice between query parts (cond ? {…} : {…}, or
   * cond && {…}) takes the branch `choices` names; one not named yet takes the first branch
   * and is recorded in `forks`, so a caller can enumerate the variants.
   */
  choices: boolean[] | null = null;
  forks: { label: string; first: boolean }[] = [];
  private fork(label: string): boolean {
    const first = this.choices![this.forks.length] ?? true;
    this.forks.push({ label, first });
    return first;
  }
  constructor(host: Host) {
    this.host = host;
  }

  /** Convert an evaluated value into something a library call may receive. */
  toLib(v: unknown): unknown {
    if (v instanceof Runtime) {
      const p = new Placeholder(this.host.placeholders.length, v.expr);
      this.host.placeholders.push(p);
      return p;
    }
    if (Array.isArray(v)) return v.map((x) => this.toLib(x));
    if (v && typeof v === "object" && Object.getPrototypeOf(v) === Object.prototype) {
      const out: Record<string, unknown> = {};
      for (const [k, x] of Object.entries(v)) out[k] = this.toLib(x);
      return out;
    }
    return v;
  }

  evalBinding(b: ScopeBinding, name: string): unknown {
    if (b.kind === "value") return b.value;
    if (b.kind === "runtime") return new Runtime(b.name);
    if (b.cache) return b.cache.v;
    b.cache = { v: new Runtime(name) }; // cycle guard
    const v = this.eval(b.init, b.module, b.scope);
    b.cache = { v };
    return v;
  }

  eval(n: AstNode, m: ParsedModule, scope: Scope): unknown {
    if (++this.depth > DEPTH_LIMIT) {
      this.depth = 0;
      throw new Unsupported("expression nesting is too deep to resolve");
    }
    try {
      return this.evalInner(n, m, scope);
    } finally {
      this.depth--;
    }
  }

  private evalInner(n: AstNode, m: ParsedModule, scope: Scope): unknown {
    switch (n.type) {
      case "StringLiteral":
      case "NumericLiteral":
      case "BooleanLiteral":
        return n.value;
      case "NullLiteral":
        return null;
      case "BigIntLiteral":
        return BigInt(n.value);
      case "Identifier": {
        if (n.name === "undefined") return undefined;
        const b = lookup(scope, n.name);
        if (b) return this.evalBinding(b, n.name);
        return this.host.resolveFree(m, n.name);
      }
      case "TSAsExpression":
      case "TSSatisfiesExpression":
      case "TSNonNullExpression":
      case "TSTypeAssertion":
      case "TSInstantiationExpression":
      case "ParenthesizedExpression":
        return this.eval(n.expression, m, scope);
      case "AwaitExpression":
        return this.eval(n.argument, m, scope);
      case "TemplateLiteral": {
        let out = "";
        for (let i = 0; i < n.quasis.length; i++) {
          out += n.quasis[i].value.cooked ?? "";
          if (i < n.expressions.length) {
            const v = this.eval(n.expressions[i], m, scope);
            if (v instanceof Runtime || (v !== null && typeof v === "object") || typeof v === "function") return new Runtime(text(m, n));
            out += String(v);
          }
        }
        return out;
      }
      case "TaggedTemplateExpression": {
        const tag = this.eval(n.tag, m, scope);
        if (typeof tag !== "function" || !this.host.isLibrary(tag)) throw new Unsupported(`uses the template tag ${text(m, n.tag)}, which isn't a supported query library`);
        const q = n.quasi;
        const strings = Object.assign(q.quasis.map((x: AstNode) => x.value.cooked), { raw: q.quasis.map((x: AstNode) => x.value.raw) });
        const values = q.expressions.map((e: AstNode) => this.toLib(this.eval(e, m, scope)));
        return this.callLib(tag as (...a: unknown[]) => unknown, undefined, [strings, ...values], n, m);
      }
      case "ArrayExpression": {
        const out: unknown[] = [];
        for (const e of n.elements) {
          if (!e) out.push(undefined);
          else if (e.type === "SpreadElement") {
            const v = this.eval(e.argument, m, scope);
            if (!Array.isArray(v)) throw new Unsupported(`spreads ${text(m, e.argument)}, which isn't known before runtime`);
            out.push(...v);
          } else out.push(this.eval(e, m, scope));
        }
        return out;
      }
      case "ObjectExpression": {
        const out: Record<string, unknown> = {};
        for (const p of n.properties) {
          if (p.type === "SpreadElement") {
            const v = this.eval(p.argument, m, scope);
            if (v === undefined || v === null || v === false) continue; // {...undefined} / {...(false && x)} spread nothing
            if (typeof v !== "object" || v instanceof Runtime) throw new Unsupported(`spreads ${text(m, p.argument)}, which isn't known before runtime`);
            Object.assign(out, v);
            continue;
          }
          const key = p.computed ? this.eval(p.key, m, scope) : p.key.type === "Identifier" ? p.key.name : p.key.value;
          if (typeof key !== "string" && typeof key !== "number") throw new Unsupported(`uses a computed key ${text(m, p.key)} that isn't known before runtime`);
          if (p.type === "ObjectMethod") out[String(key)] = this.closure(p, m, scope);
          else out[String(key)] = this.eval(p.value, m, scope);
        }
        return out;
      }
      case "ArrowFunctionExpression":
      case "FunctionExpression":
        return this.closure(n, m, scope);
      case "UnaryExpression": {
        const v = this.eval(n.argument, m, scope);
        if (v instanceof Runtime) return new Runtime(text(m, n));
        switch (n.operator) {
          case "-":
            return -(v as number);
          case "+":
            return +(v as number);
          case "!":
            return !v;
          case "typeof":
            return typeof v;
          case "void":
            return undefined;
        }
        throw new Unsupported(`uses the operator ${n.operator}`);
      }
      case "BinaryExpression": {
        const a = this.eval(n.left, m, scope);
        const b = this.eval(n.right, m, scope);
        if (a instanceof Runtime || b instanceof Runtime) return new Runtime(text(m, n));
        const isPrim = (x: unknown) => x === null || ["string", "number", "boolean", "undefined", "bigint"].includes(typeof x);
        if (!isPrim(a) || !isPrim(b)) throw new Unsupported(`combines non-literal values with ${n.operator}`);
        const x = a as any;
        const y = b as any;
        switch (n.operator) {
          case "+": return x + y;
          case "-": return x - y;
          case "*": return x * y;
          case "/": return x / y;
          case "%": return x % y;
          case "===": return x === y;
          case "!==": return x !== y;
          case "==": return x == y; // eslint-disable-line eqeqeq
          case "!=": return x != y; // eslint-disable-line eqeqeq
          case "<": return x < y;
          case ">": return x > y;
          case "<=": return x <= y;
          case ">=": return x >= y;
        }
        throw new Unsupported(`uses the operator ${n.operator}`);
      }
      case "LogicalExpression": {
        const a = this.eval(n.left, m, scope);
        if (a instanceof Runtime && this.choices && n.operator === "&&") {
          const r = this.eval(n.right, m, scope);
          if (r && typeof r === "object" && !(r instanceof Runtime)) {
            return this.fork(`${text(m, n.left).slice(0, 50)} && …`) ? r : undefined;
          }
        }
        if (a instanceof Runtime) return new Runtime(text(m, n));
        if (n.operator === "&&") return a ? this.eval(n.right, m, scope) : a;
        if (n.operator === "||") return a ? a : this.eval(n.right, m, scope);
        return a ?? this.eval(n.right, m, scope);
      }
      case "ConditionalExpression": {
        const t = this.eval(n.test, m, scope);
        if (t instanceof Runtime) {
          const a = this.eval(n.consequent, m, scope);
          const b = this.eval(n.alternate, m, scope);
          const plain = (x: unknown) => x === null || x instanceof Runtime || ["string", "number", "boolean", "undefined"].includes(typeof x);
          if (plain(a) && plain(b)) return new Runtime(text(m, n));
          if (this.choices) {
            return this.fork(`${text(m, n.test).slice(0, 50)} ? … : …`) ? a : b;
          }
          throw new Unsupported(`chooses between query parts at runtime (${text(m, n.test)} ? … : …)`);
        }
        return this.eval(t ? n.consequent : n.alternate, m, scope);
      }
      case "MemberExpression":
      case "OptionalMemberExpression": {
        const obj = this.eval(n.object, m, scope);
        if (obj instanceof Runtime) return new Runtime(text(m, n));
        const key = n.computed ? this.eval(n.property, m, scope) : n.property.name;
        if (key instanceof Runtime) return new Runtime(text(m, n));
        if (typeof key !== "string" && typeof key !== "number") throw new Unsupported(`reads a property that isn't known before runtime (${text(m, n)})`);
        if (BLOCKED_PROPS.has(String(key))) throw new Unsupported(`reads ${String(key)}, which Crashpad doesn't evaluate`);
        if (obj === null || obj === undefined) {
          if (n.optional || n.type === "OptionalMemberExpression") return undefined;
          throw new Unsupported(`reads ${String(key)} of ${obj === null ? "null" : "undefined"} (${text(m, n)})`);
        }
        if (typeof obj === "string" && key === "length") return obj.length;
        if (Array.isArray(obj) && key === "length") return obj.length;
        const v = (obj as Record<string | number, unknown>)[key];
        if (typeof v === "function" && !this.host.isLibrary(obj) && !this.host.isLibrary(v)) {
          if (typeof obj === "string" && STRING_METHODS.has(String(key))) return (v as (...a: unknown[]) => unknown).bind(obj);
          if (Array.isArray(obj) && ARRAY_METHODS.has(String(key))) return (v as (...a: unknown[]) => unknown).bind(obj);
          if (v instanceof InterpretedFn) return v;
          if (this.opaqueCalls) return new Runtime(text(m, n));
          throw new Unsupported(`calls ${text(m, n)}, which isn't a query-library method`);
        }
        if (typeof v === "function") return bindLib(v as (...a: unknown[]) => unknown, obj);
        if (this.host.isLibrary(obj) && v && typeof v === "object") return markLib(v);
        return v;
      }
      case "CallExpression":
      case "OptionalCallExpression": {
        const callee = this.eval(n.callee, m, scope);
        if (callee instanceof Runtime) {
          if (this.opaqueCalls) return new Runtime(text(m, n));
          throw new Unsupported(`calls ${text(m, n.callee)}, which is application code or only known at runtime`);
        }
        if (this.opaqueCalls && callee instanceof InterpretedFn) {
          try {
            return callee.invoke(n.arguments.map((a: AstNode) => (a.type === "SpreadElement" ? new Runtime(text(m, a)) : this.eval(a, m, scope))));
          } catch (err) {
            if (err instanceof Unsupported) return new Runtime(text(m, n));
            throw err;
          }
        }
        const args: unknown[] = [];
        for (const a of n.arguments) {
          if (a.type === "SpreadElement") {
            const v = this.eval(a.argument, m, scope);
            if (!Array.isArray(v)) throw new Unsupported(`spreads ${text(m, a.argument)}, which isn't known before runtime`);
            args.push(...v);
          } else args.push(this.eval(a, m, scope));
        }
        if (callee instanceof InterpretedFn) return callee.invoke(args);
        if (typeof callee !== "function") throw new Unsupported(`calls ${text(m, n.callee)}, which isn't a function Crashpad can evaluate`);
        if (!this.host.isLibrary(callee)) {
          // Bound string/array helpers: plain data only.
          if (args.some((x) => x instanceof Runtime)) return new Runtime(text(m, n));
          return (callee as (...a: unknown[]) => unknown)(...args.map((x) => (x instanceof InterpretedFn ? x.asFunction() : x)));
        }
        return this.callLib(callee as (...a: unknown[]) => unknown, undefined, args.map((x) => this.toLib(x)), n, m);
      }
      case "NewExpression": {
        const callee = this.eval(n.callee, m, scope);
        if (typeof callee === "function" && this.host.isLibrary(callee)) {
          const args = n.arguments.map((a: AstNode) => this.toLib(this.eval(a, m, scope)));
          try {
            return markLib(new (callee as new (...a: unknown[]) => unknown)(...args));
          } catch (err) {
            throw new Unsupported(`the query library rejected ${text(m, n)}: ${(err as Error).message}`);
          }
        }
        return new Runtime(text(m, n));
      }
      case "SequenceExpression":
        return this.eval(n.expressions[n.expressions.length - 1], m, scope);
      default:
        throw new Unsupported(`uses ${n.type}, which Crashpad doesn't evaluate`);
    }
  }

  callLib(fn: (...a: unknown[]) => unknown, self: unknown, args: unknown[], n: AstNode, m: ParsedModule): unknown {
    const real = args.map((a) => (a instanceof InterpretedFn ? a.asFunction() : a));
    let out: unknown;
    try {
      out = fn.apply(self, real);
    } catch (err) {
      if (err instanceof Unsupported) throw err;
      const ph = findPlaceholder(real);
      if (ph) throw new Unsupported(`passes a value only known at runtime (${ph.expr}) where the query library needs it in advance`);
      throw new Unsupported(`the query library rejected ${text(m, n)}: ${(err as Error).message}`);
    }
    return markLib(out);
  }

  private closure(n: AstNode, m: ParsedModule, scope: Scope): InterpretedFn {
    return new InterpretedFn(this, n, m, scope);
  }
}

/** A function from the source, interpreted when a library calls it (e.g. Kysely's `(eb) => …`). */
export class InterpretedFn {
  private it: Interpreter;
  readonly node: AstNode;
  private m: ParsedModule;
  private scope: Scope;
  constructor(it: Interpreter, node: AstNode, m: ParsedModule, scope: Scope) {
    this.it = it;
    this.node = node;
    this.m = m;
    this.scope = scope;
  }

  invoke(args: unknown[]): unknown {
    const s: Scope = { vars: new Map(), parent: this.scope };
    this.node.params.forEach((p: AstNode, i: number) => bindPattern(s, p, args[i], this.m));
    const body = this.node.body;
    if (body.type !== "BlockStatement") return this.it.eval(body, this.m, s);
    for (const st of body.body) {
      if (st.type === "ReturnStatement") return st.argument ? this.it.eval(st.argument, this.m, s) : undefined;
      if (st.type === "VariableDeclaration" && st.kind === "const") {
        for (const d of st.declarations) if (d.id.type === "Identifier" && d.init) s.vars.set(d.id.name, { kind: "const", init: d.init, scope: s, module: this.m });
        continue;
      }
      throw new Unsupported(`a callback uses ${st.type}, which Crashpad doesn't evaluate`);
    }
    return undefined;
  }

  asFunction(): (...a: unknown[]) => unknown {
    const self = this;
    return function (this: unknown, ...a: unknown[]) {
      return self.it.toLib(self.invoke(a.map(markLib)));
    };
  }
}

function bindPattern(s: Scope, p: AstNode, v: unknown, m: ParsedModule): void {
  if (p.type === "Identifier") s.vars.set(p.name, { kind: "value", value: v });
  else if (p.type === "AssignmentPattern") bindPattern(s, p.left, v === undefined ? new Runtime(text(m, p)) : v, m);
  else if (p.type === "ObjectPattern" && v && (typeof v === "object" || typeof v === "function")) {
    for (const prop of p.properties) {
      if (prop.type === "ObjectProperty" && !prop.computed) {
        const raw = (v as Record<string, unknown>)[prop.key.name ?? prop.key.value];
        // Methods taken off a library object (({ fn }) => fn.count(…)) stay bound to it.
        // Function objects with their own helpers (Kysely's fn.count) keep them; plain methods are bound.
        const ownProps = typeof raw === "function" && Object.keys(raw).length > 0;
        const val = typeof raw === "function" && isMarkedLib(v) ? markLib(ownProps ? raw : (raw as (...a: unknown[]) => unknown).bind(v)) : raw && typeof raw === "object" && isMarkedLib(v) ? markLib(raw) : raw;
        bindPattern(s, prop.value, val, m);
      }
    }
  } else if (p.type === "TSParameterProperty") bindPattern(s, p.parameter, v, m);
  else throw new Unsupported(`a callback parameter uses ${p.type}, which Crashpad doesn't evaluate`);
}

function findPlaceholder(v: unknown, depth = 0): Placeholder | null {
  if (v instanceof Placeholder) return v;
  if (depth > 4 || !v || typeof v !== "object") return null;
  for (const x of Array.isArray(v) ? v : Object.getPrototypeOf(v) === Object.prototype ? Object.values(v) : []) {
    const f = findPlaceholder(x, depth + 1);
    if (f) return f;
  }
  return null;
}

const libValues = new WeakSet<object>();

export function markLib<T>(v: T): T {
  if (v && (typeof v === "object" || typeof v === "function")) {
    try {
      libValues.add(v as unknown as object);
    } catch {
      /* frozen primitives wrappers */
    }
  }
  return v;
}

export function isMarkedLib(v: unknown): boolean {
  return !!v && (typeof v === "object" || typeof v === "function") && libValues.has(v as object);
}

function bindLib(fn: (...a: unknown[]) => unknown, self: unknown): (...a: unknown[]) => unknown {
  const b = fn.bind(self);
  libValues.add(b);
  return b;
}
