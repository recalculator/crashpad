import { describe, expect, it } from "vitest";
import { CaptureIncomplete, lateWrites, logSync, writtenTables } from "../../src/prisma/capture.ts";
import { type Outcome, type PrismaSideInfo, type Run, toFinding } from "../../src/prisma/engine.ts";
import type { PrismaCall } from "../../src/queries/types.ts";

/**
 * A stand-in for Prisma's query log: statements are queued when "sent" and appended to the
 * log only when the test delivers them, so delivery order and timing are exact.
 */
class FakeLog {
  readonly statements: string[] = [];
  private queue: string[] = [];
  /** How many queued events to deliver on each tick; 0 delivers nothing. */
  perTick = Infinity;
  send(sql: string): void {
    this.queue.push(sql);
  }
  deliver(n = Infinity): void {
    this.statements.push(...this.queue.splice(0, n));
  }
  /** Move a queued statement to the end of the queue (delivered after later ones). */
  postpone(match: RegExp): void {
    const i = this.queue.findIndex((s) => match.test(s));
    if (i >= 0) this.queue.push(...this.queue.splice(i, 1));
  }
  tx() {
    return { $queryRawUnsafe: async (sql: string) => void this.send(sql) };
  }
  tick = async (): Promise<void> => {
    this.deliver(this.perTick);
  };
}

const UPDATE = 'UPDATE "public"."posts" SET "post_title" = $1 WHERE "public"."posts"."author_id" = $2';

describe("reading a call's statements from Prisma's query log", () => {
  it("in order: the statements between the markers are the call's", async () => {
    const log = new FakeLog();
    const mark = (await logSync(log.tx(), log.statements, 1000, log.tick)) + 1;
    log.send(UPDATE);
    const end = await logSync(log.tx(), log.statements, 1000, log.tick);
    expect(writtenTables(log.statements.slice(mark, end))).toEqual(['"public"."posts"']);
    expect(lateWrites(log.statements, end)).toEqual([]);
  });

  it("delayed: waits for events that arrive after the call resolved", async () => {
    const log = new FakeLog();
    log.perTick = 0;
    const tx = log.tx();
    const markP = logSync(tx, log.statements, 1000, async () => {
      log.deliver(1);
    });
    const mark = (await markP) + 1;
    log.send(UPDATE); // the call has resolved, its event is still queued
    let ticks = 0;
    const end = await logSync(tx, log.statements, 1000, async () => {
      if (++ticks >= 3) log.deliver(1); // one event per tick, starting late
    });
    expect(ticks).toBeGreaterThanOrEqual(4);
    expect(writtenTables(log.statements.slice(mark, end))).toEqual(['"public"."posts"']);
  });

  it("missing: a marker that never arrives makes the capture incomplete, not empty", async () => {
    const log = new FakeLog();
    log.perTick = 0;
    await expect(logSync(log.tx(), log.statements, 20, log.tick)).rejects.toBeInstanceOf(CaptureIncomplete);
  });

  it("reordered: a write logged after the end marker is detected", async () => {
    const log = new FakeLog();
    const mark = (await logSync(log.tx(), log.statements, 1000, log.tick)) + 1;
    log.send(UPDATE);
    // The UPDATE's event is delivered after the end marker's.
    const tx = log.tx();
    const endP = logSync(tx, log.statements, 1000, async () => {
      log.postpone(/^UPDATE/);
      log.deliver(1);
    });
    const end = await endP;
    expect(writtenTables(log.statements.slice(mark, end))).toEqual([]);
    log.deliver();
    expect(lateWrites(log.statements, end)).toEqual([UPDATE]);
  });
});

const call: PrismaCall = { id: "prisma-model:src/a.ts:1", origin: { path: "src/a.ts", line: 1, column: 1 }, model: "post", action: "updateMany", args: {}, category: "write", runtime: [], inTransactionCallback: false, key: "post.updateMany", construct: "prisma.post.updateMany" };
const side: PrismaSideInfo = { version: "6.8.2", versionFrom: "package-lock.json", schemaPath: "prisma/schema.prisma", schemaNotes: [], problem: null };
const posts = { '"public"."posts"': ['{"id":1,"post_title":"x"}'] };
const ok = (extra: Partial<Run> = {}): Run => ({ status: "ok", result: { count: 1 }, sql: [UPDATE], state: posts, durationMs: 1, ...extra });
const ran = (b1: Run, c1: Run, b2: Run, category: "read" | "write" = "write"): [PrismaCall, Extract<Outcome, { status: "ran" }>] => [{ ...call, category }, { id: call.id, status: "ran", inputs: [], notes: [], b1, c1, b2 }];
const judge = (b1: Run, c1: Run, b2: Run, category: "read" | "write" = "write") => {
  const [c, r] = ran(b1, c1, b2, category);
  return toFinding(c, r, "baseline-query-on-migrated-schema", side);
};
const lost = "Prisma's query log didn't show a marker statement within 5000 ms";

describe("verdicts when the statement log is incomplete", () => {
  it("a complete capture with the same state is the same", () => {
    expect(judge(ok(), ok(), ok()).status).toBe("same");
  });

  it("an incomplete capture on any run makes a write inconclusive, never the same", () => {
    for (const [b1, c1, b2] of [
      [ok({ state: undefined, captureIncomplete: lost }), ok(), ok()],
      [ok(), ok({ state: undefined, captureIncomplete: lost }), ok()],
      [ok(), ok(), ok({ state: undefined, captureIncomplete: lost })],
    ] as const) {
      const f = judge(b1, c1, b2);
      expect(f.status).toBe("inconclusive");
      expect(f.message).toMatch(/what the call stored couldn't be compared/);
    }
  });

  it("identical baseline runs that disagree on the written tables are inconclusive, not a difference", () => {
    const f = judge(ok({ state: {} }), ok(), ok());
    expect(f.status).toBe("inconclusive");
    expect(f.message).toMatch(/two identical baseline runs showed writes to different tables/);
  });

  it("a one-sided write that both baseline runs agree on is still a difference", () => {
    const f = judge(ok({ state: {} }), ok(), ok({ state: {} }));
    expect(f.status).toBe("changed-result");
    expect(f.message).toMatch(/on the migrated database only/);
  });

  it("a regression or a changed result established independently is kept", () => {
    const err = { status: "error" as const, error: { code: "42703", name: "P2022", message: "column does not exist" }, sql: [UPDATE], durationMs: 1 };
    expect(judge(ok({ state: undefined, captureIncomplete: lost }), err, ok()).status).toBe("regression");
    expect(judge(ok({ state: undefined, captureIncomplete: lost }), ok({ result: { count: 2 }, state: undefined, captureIncomplete: lost }), ok()).status).toBe("changed-result");
  });

  it("a write whose stored data wasn't compared is marked as matched on its result only", () => {
    const f = judge(ok({ state: undefined, stateSkipped: '"public"."posts" holds more than 1000 rows' }), ok({ state: undefined }), ok({ state: undefined }));
    expect(f.status).toBe("same");
    expect(f.stateNotCompared).toMatch(/more than 1000 rows/);
  });

  it("a read with an incomplete capture keeps its result comparison and says the SQL may be incomplete", () => {
    const f = judge(ok({ state: undefined, captureIncomplete: lost }), ok({ state: undefined }), ok({ state: undefined }), "read");
    expect(f.status).toBe("same");
    expect(f.notes.join(" ")).toMatch(/the SQL shown may be incomplete/);
  });

  it("a baseline failure on a missing column without the failed statement is still not a pass", () => {
    const err = { status: "error" as const, error: { code: null, name: "P2022", message: "The column `users.nickname` does not exist in the current database." }, sql: [], durationMs: 1 };
    const f = judge(err, ok(), ok(), "read");
    expect(f.status).toBe("could-not-run-at-baseline");
    expect(f.baselineIncompatibility).toEqual({ kind: "missing-column", object: "users.nickname" });
    expect(f.sql).toBe("");
  });

  it("names the missing column from the database's message when Prisma's doesn't (older adapters)", () => {
    const err = (databaseError?: string) => ({ status: "error" as const, error: { code: null, name: "P2022", message: "Invalid `prisma.user.findMany()` invocation: The column `(not available)` does not exist in the current database." }, sql: [], failedStatement: 'SELECT "public"."users"."id", "public"."users"."nickname" FROM "public"."users"', ...(databaseError ? { databaseError } : {}), durationMs: 1 });
    expect(judge(err("42703: column users.nickname does not exist"), ok(), ok(), "read").baselineIncompatibility).toEqual({ kind: "missing-column", object: "users.nickname" });
    expect(judge(err('42703: column "nickname" does not exist'), ok(), ok(), "read").baselineIncompatibility).toEqual({ kind: "missing-column", object: "users.nickname" });
    // No database message: the column isn't guessed; the call is still not a pass.
    const unknown = judge(err(), ok(), ok(), "read");
    expect(unknown.baselineIncompatibility).toBeUndefined();
    expect(unknown.status).toBe("could-not-run-at-baseline");
  });
});

