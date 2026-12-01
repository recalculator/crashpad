/**
 * Reading what Prisma's engine sent, from its query log, for one call.
 *
 * Prisma reports statements through `$on("query")` callbacks. Nothing documents that a
 * statement's callback arrives before the call that sent it resolves, so the log is
 * bracketed with tagged marker statements run on the same transaction: once a marker is in
 * the log, every statement the transaction sent before it is too (statements on one
 * connection are logged in order). If a marker never appears, the capture is incomplete,
 * and callers must treat what it would have shown as unknown, never as "nothing written".
 *
 * Self-contained (no imports) because the runner loads it in a child process.
 */

export class CaptureIncomplete extends Error {}

export const WRITE_TARGET = /^\s*(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+((?:"(?:[^"]|"")+"\.)?"(?:[^"]|"")+")/i;

/** Tables the statements write to (INSERT/UPDATE/DELETE targets), in first-seen order. */
export function writtenTables(statements: string[]): string[] {
  return [...new Set(statements.map((s) => WRITE_TARGET.exec(s)?.[1]).filter((x): x is string => !!x))];
}

export const isMarker = (s: string): boolean => /\bcrashpad_sync_\d+\b/.test(s);

let syncs = 0;

/**
 * Run a marker statement and wait until the log shows it. Returns the marker's index in
 * `statements`. Throws CaptureIncomplete if it doesn't appear within `timeoutMs`.
 */
export async function logSync(tx: { $queryRawUnsafe: (sql: string) => Promise<unknown> }, statements: string[], timeoutMs = 5_000, tick = () => new Promise<void>((r) => setTimeout(r, 5))): Promise<number> {
  const tag = `crashpad_sync_${++syncs}`;
  await tx.$queryRawUnsafe(`SELECT 1 AS ${tag}`);
  const until = Date.now() + timeoutMs;
  for (;;) {
    const i = statements.findIndex((s) => s.includes(tag));
    if (i >= 0) return i;
    if (Date.now() > until) throw new CaptureIncomplete(`Prisma's query log didn't show a marker statement within ${timeoutMs} ms, so the statements this call sent aren't known`);
    await tick();
  }
}

/**
 * Statements of the call that the log showed only after its end marker: writes logged out of
 * order. Crashpad's own statements after that marker (SET CONSTRAINTS, the state reads, the
 * next marker) never write, so any write there belongs to the call.
 */
export function lateWrites(statements: string[], end: number): string[] {
  return statements.slice(end + 1).filter((s) => !isMarker(s) && WRITE_TARGET.test(s));
}
