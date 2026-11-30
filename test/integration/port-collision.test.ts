import { execFileSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { tempDir } from "../helpers/project.ts";

/**
 * Crashpad picks a free port, closes it, and then starts the app on it, so another process can
 * take the port in between. Readiness is "the port answers", so before the fix the other
 * process's listener was taken for the app: startup "passed" and API checks went to the wrong
 * server, on one side only, which reported the change as breaking them. (Or the app exited with
 * EADDRINUSE, reported as a startup failure.)
 *
 * The race is forced: the first port handed out is held by another listener, and the service's
 * "is it in use?" probe is made to miss it once, as if the port was taken just after the probe.
 */

let squatter: net.Server;
let squatted = 0;
const hand = { taken: false, probeMisses: 1 };

vi.mock("../../src/engines/app.ts", async (importOriginal) => {
  const m = await importOriginal<typeof import("../../src/engines/app.ts")>();
  return {
    ...m,
    freePort: async () => {
      if (!hand.taken && squatted) {
        hand.taken = true;
        return squatted;
      }
      return m.freePort();
    },
    portInUse: async (port: number) => {
      if (port === squatted && hand.probeMisses > 0) {
        hand.probeMisses--;
        return false;
      }
      return m.portInUse(port);
    },
  };
});

beforeAll(async () => {
  // Probes connect and disconnect at once, which resets these sockets on Linux; that's expected.
  squatter = net.createServer((s) => {
    s.on("error", () => {});
    s.end("HTTP/1.1 500 Not the app\r\ncontent-length: 0\r\n\r\n");
  });
  await new Promise<void>((r) => squatter.listen(0, "127.0.0.1", () => r()));
  squatted = (squatter.address() as net.AddressInfo).port;
});
afterAll(() => new Promise<void>((r) => squatter.close(() => r())));

function repoWith(files: Record<string, string>): string {
  const dir = tempDir();
  for (const [p, c] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, p)), { recursive: true });
    fs.writeFileSync(path.join(dir, p), c);
  }
  const g = (...a: string[]) => execFileSync("git", a, { cwd: dir, env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.test", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.test" } });
  g("init", "-q", "-b", "main");
  g("add", "-A");
  g("commit", "-q", "-m", "base");
  g("switch", "-q", "-c", "change");
  g("commit", "-q", "--allow-empty", "-m", "change");
  return dir;
}

describe("app startup when the chosen port is taken in between", () => {
  it("doesn't count another process's listener as the app being ready", async () => {
    const { AppProcess } = await import("../../src/engines/app.ts");
    const dir = tempDir();
    fs.writeFileSync(path.join(dir, "server.js"), 'require("node:http").createServer((q, s) => s.end("{}")).listen(Number(process.env.PORT), "127.0.0.1");\n');
    const proc = new AppProcess({ command: [process.execPath, "server.js"], cwd: dir, env: { ...process.env, PORT: String(squatted) } as Record<string, string>, port: squatted });
    try {
      expect(await proc.start({ timeoutMs: 5000 })).toEqual({ status: "port-in-use", port: squatted });
    } finally {
      await proc.stop();
    }
  });

  it("starts the app again on another port instead of blaming the change", async () => {
    const { resolveContext, suiteInputFrom } = await import("../../src/context.ts");
    const { discoverer } = await import("../../src/discovery/index.ts");
    const { runSuite } = await import("../../src/suite/runner.ts");
    const { renderSuiteMarkdown } = await import("../../src/suite/markdown.ts");
    const server = `import http from "node:http";\nhttp.createServer((q, s) => { s.writeHead(200, {"content-type": "application/json"}); s.end("{}"); }).listen(Number(process.env.PORT), "127.0.0.1");\n`;
    const openapi = { openapi: "3.0.3", info: { title: "t", version: "1" }, paths: { "/health": { get: { responses: { "200": { description: "ok", content: { "application/json": { schema: { type: "object" } } } } } } } } };
    const repo = repoWith({ "package.json": JSON.stringify({ type: "module", scripts: { start: "node server.js" } }), "server.js": server, ".env.example": "PORT=3000\n", "openapi.json": JSON.stringify(openapi) });
    const ctx = await resolveContext({ cwd: repo, base: "main", head: "change" });
    const { report } = await runSuite({ ...suiteInputFrom(ctx, "postgres://127.0.0.1:1/none"), discover: discoverer() });
    // The squatted port was handed out, and startup still passed on both sides…
    expect(hand.taken).toBe(true);
    expect(report.findings.find((f) => f.id === "config:startup")?.classification, renderSuiteMarkdown(report)).toBe("pass");
    expect(report.findings.find((f) => f.id === "api:smoke:GET /health")?.classification, renderSuiteMarkdown(report)).toBe("pass");
    expect(report.exitCode).toBe(0);
    // …because the app was started again after the probe missed the collision.
    expect(hand.probeMisses).toBe(0);
  }, 120_000);
});
