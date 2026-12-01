import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { PreparedSchema } from "./project.ts";

/**
 * Prisma's own packages, installed per version into a directory Crashpad owns, and Prisma
 * Clients generated there from a prepared schema.
 *
 * - Only `prisma` and `@prisma/client` are installed, never the project's dependencies, and
 *   with lifecycle scripts disabled (`--ignore-scripts`).
 * - `npm` and `prisma generate` run with a minimal environment: no tokens, no database
 *   URLs, no CI secrets, and HOME pointing into the toolchain directory, so user-level
 *   npm or Prisma configuration isn't read either.
 * - The schema has only Prisma Client's generator (see prepareSchema); no project-defined
 *   generator runs.
 */

export function prismaCacheRoot(): string {
  return process.env.CRASHPAD_PRISMA_CACHE ?? path.join(os.homedir(), ".cache", "crashpad", "prisma");
}

/** Environment for npm and Prisma's CLI: nothing from the caller beyond PATH and proxy/mirror settings. */
export function toolchainEnv(home: string): Record<string, string> {
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: home,
    npm_config_cache: path.join(home, ".npm"),
    npm_config_update_notifier: "false",
    npm_config_fund: "false",
    npm_config_audit: "false",
    CHECKPOINT_DISABLE: "1",
    PRISMA_HIDE_UPDATE_MESSAGE: "1",
    PRISMA_GENERATE_SKIP_AUTOINSTALL: "1",
  };
  for (const k of ["HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "https_proxy", "http_proxy", "no_proxy", "npm_config_registry", "PRISMA_ENGINES_MIRROR", "SystemRoot", "TMPDIR"]) {
    const v = process.env[k];
    if (v && !/[:/]\/\/[^/@\s]*:[^/@\s]*@/.test(v)) env[k] = v; // never pass credentials embedded in a URL
  }
  return env;
}

function run(cmd: string, args: string[], cwd: string, env: Record<string, string>, timeoutMs: number): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    execFile(cmd, args, { cwd, env, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      const code = err ? (typeof (err as { code?: unknown }).code === "number" ? ((err as { code: number }).code) : 1) : 0;
      resolve({ code, out: `${stdout}${stderr}`.trim() });
    });
  });
}

async function withLock<T>(lock: string, fn: () => Promise<T>, waitMs = 300_000): Promise<T> {
  const start = Date.now();
  for (;;) {
    try {
      fs.mkdirSync(lock);
      break;
    } catch {
      // A lock older than the wait limit was left by a killed process.
      try {
        if (Date.now() - fs.statSync(lock).mtimeMs > waitMs) fs.rmSync(lock, { recursive: true, force: true });
      } catch {
        /* gone already */
      }
      if (Date.now() - start > waitMs) throw new Error(`timed out waiting for ${lock}`);
      await new Promise((r) => setTimeout(r, 250));
    }
  }
  try {
    return await fn();
  } finally {
    fs.rmSync(lock, { recursive: true, force: true });
  }
}

export type Toolchain = { ok: true; dir: string; version: string } | { ok: false; reason: string };

/** Install prisma@version and @prisma/client@version (once per version). */
export async function ensureToolchain(version: string, opts: { adapter?: "pg" | null; packages?: Record<string, string> } = {}, timeoutMs = 300_000): Promise<Toolchain> {
  if (!/^\d+\.\d+\.\d+$/.test(version)) return { ok: false, reason: `Prisma version ${version} isn't an exact release version` };
  const root = prismaCacheRoot();
  fs.mkdirSync(root, { recursive: true });
  const dir = path.join(root, version);
  const ready = path.join(dir, ".crashpad-ready");
  const base = fs.existsSync(ready) ? ({ ok: true, dir, version } as const) : await withLock(`${dir}.lock`, async (): Promise<Toolchain> => {
    if (fs.existsSync(ready)) return { ok: true, dir, version };
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(path.join(dir, "home"), { recursive: true });
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "crashpad-prisma-toolchain", private: true }));
    const r = await run("npm", ["install", "--ignore-scripts", "--no-audit", "--no-fund", "--no-save", "--loglevel=error", `prisma@${version}`, `@prisma/client@${version}`], dir, toolchainEnv(path.join(dir, "home")), timeoutMs);
    if (r.code !== 0) return { ok: false, reason: `installing Prisma ${version} failed: ${r.out.split("\n").slice(-3).join(" ")}` };
    fs.writeFileSync(ready, new Date().toISOString());
    return { ok: true, dir, version };
  });
  if (!base.ok) return base;
  // The driver adapter and further Prisma packages (validation only, e.g. @prisma/extension-read-replicas), at exact
  // versions, lifecycle scripts disabled. `npm install --no-save` removes packages it isn't given, so every install
  // lists everything installed so far (recorded by markers).
  const extras = Object.entries(opts.packages ?? {});
  for (const [name, v] of extras) if (!/^@prisma\/[a-z-]+$/.test(name) || !/^\d+\.\d+\.\d+$/.test(v)) return { ok: false, reason: `won't install ${name}@${v}: only exact versions of @prisma packages` };
  const adapterReady = path.join(dir, ".crashpad-ready-adapter-pg");
  const markerOf = (name: string, v: string) => path.join(dir, `.crashpad-ready-pkg-${name.replace(/[@/]/g, "_")}@${v}`);
  const missing = () => (opts.adapter && !fs.existsSync(adapterReady)) || extras.some(([n, v]) => !fs.existsSync(markerOf(n, v)));
  if (!missing()) return base;
  return withLock(`${dir}.lock`, async (): Promise<Toolchain> => {
    if (!missing()) return base;
    const installed = fs.readdirSync(dir).filter((f) => f.startsWith(".crashpad-ready-pkg-")).map((f) => f.slice(".crashpad-ready-pkg-".length).replace(/^_([^_]+)_/, "@$1/"));
    const wanted = new Set([`prisma@${version}`, `@prisma/client@${version}`, ...(opts.adapter || fs.existsSync(adapterReady) ? [`@prisma/adapter-pg@${version}`] : []), ...installed, ...extras.map(([n, v]) => `${n}@${v}`)]);
    const r = await run("npm", ["install", "--ignore-scripts", "--no-audit", "--no-fund", "--no-save", "--loglevel=error", ...wanted], dir, toolchainEnv(path.join(dir, "home")), timeoutMs);
    if (r.code !== 0) return { ok: false, reason: `installing ${[...wanted].slice(2).join(", ")} failed: ${r.out.split("\n").slice(-3).join(" ")}` };
    if ([...wanted].some((w) => w.startsWith("@prisma/adapter-pg@"))) fs.writeFileSync(adapterReady, new Date().toISOString());
    for (const [n, v] of extras) fs.writeFileSync(markerOf(n, v), new Date().toISOString());
    return base;
  });
}

export type GeneratedClient = { ok: true; dir: string } | { ok: false; reason: string };

/** Generate a Prisma Client for this schema inside the toolchain directory (once per schema). */
export async function generateClient(tc: { dir: string; version: string }, schema: PreparedSchema, timeoutMs = 300_000): Promise<GeneratedClient> {
  const dir = path.join(tc.dir, "clients", schema.hash);
  const ready = path.join(dir, ".crashpad-ready");
  const done = () => fs.existsSync(ready) && fs.existsSync(path.join(dir, "dmmf", "dmmf.json"));
  if (done()) return { ok: true, dir: path.join(dir, "client") };
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  return withLock(`${dir}.lock`, async () => {
    if (done()) return { ok: true, dir: path.join(dir, "client") };
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    const out = path.join(dir, "client");
    // Crashpad's own generator writes the full DMMF next to the client (see dmmf-generator.ts).
    const self = fileURLToPath(import.meta.url);
    const genSrc = path.join(path.dirname(self), self.endsWith(".ts") ? "dmmf-generator.ts" : "dmmf-generator.js");
    const gen = path.join(tc.dir, `crashpad-dmmf-generator${path.extname(genSrc)}`);
    fs.copyFileSync(genSrc, gen);
    const dmmfGen = /\s|"/.test(gen) ? "" : `\ngenerator crashpad_dmmf {\n  provider = "node ${gen.replace(/\\/g, "/")}"\n  output   = "${path.join(dir, "dmmf").replace(/\\/g, "/")}"\n}\n`;
    fs.writeFileSync(path.join(dir, "schema.prisma"), `${schema.text.replace("CRASHPAD_OUTPUT", out.replace(/\\/g, "/"))}${dmmfGen}`);
    const cli = path.join(tc.dir, "node_modules", "prisma", "build", "index.js");
    const r = await run(process.execPath, [cli, "generate", "--schema", path.join(dir, "schema.prisma")], dir, toolchainEnv(path.join(tc.dir, "home")), timeoutMs);
    if (r.code !== 0 || !fs.existsSync(path.join(out, schema.entry ?? "index.js")) || !fs.existsSync(path.join(dir, "dmmf", "dmmf.json"))) return { ok: false, reason: `prisma generate (Prisma ${tc.version}) failed: ${r.out.split("\n").filter((l) => /error|Error/.test(l)).slice(0, 4).join(" ") || r.out.slice(-300)}` };
    fs.writeFileSync(ready, new Date().toISOString());
    return { ok: true, dir: out };
  });
}
