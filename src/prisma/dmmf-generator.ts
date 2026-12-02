/**
 * A Prisma generator (Crashpad's own, never the project's) that writes the schema's full
 * DMMF to `<output>/dmmf.json`. `prisma generate` hands every generator the DMMF over its
 * JSON-RPC protocol; the generated client's runtime copy can be reduced (engineType =
 * "client"), so the runner reads this one to type runtime inputs.
 *
 * Protocol (as @prisma/generator-helper implements it): requests arrive as JSON lines on
 * stdin; responses go to stderr as JSON lines.
 */
import fs from "node:fs";
import path from "node:path";

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buffer += chunk;
  let i: number;
  while ((i = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, i).trim();
    buffer = buffer.slice(i + 1);
    if (line) handle(JSON.parse(line) as { id: number; method: string; params: any });
  }
});

function reply(id: number, result: unknown): void {
  process.stderr.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
}

function handle(msg: { id: number; method: string; params: any }): void {
  if (msg.method === "getManifest") {
    reply(msg.id, { manifest: { prettyName: "Crashpad DMMF", defaultOutput: "./crashpad-dmmf", requiresEngines: [] } });
    return;
  }
  if (msg.method === "generate") {
    const out = msg.params?.generator?.output?.value as string | undefined;
    if (out) {
      fs.mkdirSync(out, { recursive: true });
      fs.writeFileSync(path.join(out, "dmmf.json"), JSON.stringify(msg.params.dmmf.datamodel));
    }
    reply(msg.id, null);
    return;
  }
  reply(msg.id, null);
}
