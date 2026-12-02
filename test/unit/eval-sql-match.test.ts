import { describe, expect, it } from "vitest";
import { insertsInto, usesColumn } from "../../scripts/eval/sql-match.ts";

// The three crawlseo calls (release evaluation, breaking-rename of "Site"."userId") that the
// evaluation's matcher counted as flagged outside the renamed column. Each one uses it.
const SITE_CREATE = 'INSERT INTO "public"."Site" ("id","userId","domain","gscProperty","createdAt","updatedAt") VALUES ($1,$2,$3,$4,$5,$6) RETURNING "public"."Site"."id", "public"."Site"."domain", "public"."Site"."gscProperty", "public"."Site"."createdAt"';
const BING_WEEKLY = 'DELETE FROM "public"."BingSearchWeekly" WHERE EXISTS(SELECT "t0"."id" FROM "public"."Site" AS "t0" WHERE ("t0"."userId" = $1 AND ("public"."BingSearchWeekly"."siteId") = ("t0"."id") AND "t0"."id" IS NOT NULL))';
const BING_DAILY = 'DELETE FROM "public"."BingDaily" WHERE EXISTS(SELECT "t0"."id" FROM "public"."Site" AS "t0" WHERE ("t0"."userId" = $1 AND ("public"."BingDaily"."siteId") = ("t0"."id") AND "t0"."id" IS NOT NULL))';

describe("evaluation SQL matcher: does a statement use a table's column?", () => {
  it("recognizes the three crawlseo statements the release evaluation misclassified", () => {
    expect(usesColumn(SITE_CREATE, "Site", "userId")).toBe(true); // unqualified INSERT column list
    expect(usesColumn(BING_WEEKLY, "Site", "userId")).toBe(true); // subquery alias "t0"
    expect(usesColumn(BING_DAILY, "Site", "userId")).toBe(true);
  });

  it("recognizes qualified references and UPDATE assignments", () => {
    expect(usesColumn('SELECT "public"."Site"."userId" FROM "public"."Site"', "Site", "userId")).toBe(true);
    expect(usesColumn('SELECT "Site"."userId" FROM "Site"', "Site", "userId")).toBe(true);
    expect(usesColumn('UPDATE "public"."Site" SET "userId" = $1, "updatedAt" = $2 WHERE "public"."Site"."id" = $3', "Site", "userId")).toBe(true);
  });

  it("doesn't count another table's column of the same name", () => {
    expect(usesColumn('SELECT "public"."ApiKey"."userId" FROM "public"."ApiKey" WHERE "public"."ApiKey"."userId" = $1', "Site", "userId")).toBe(false);
    expect(usesColumn('INSERT INTO "public"."Alert" ("id","userId") VALUES ($1,$2) RETURNING "public"."Alert"."userId"', "Site", "userId")).toBe(false);
    expect(usesColumn('UPDATE "public"."Alert" SET "userId" = $1 WHERE "public"."Alert"."id" = $2', "Site", "userId")).toBe(false);
    // A column whose name merely starts the same way.
    expect(usesColumn('SELECT "public"."Site"."userIdLegacy" FROM "public"."Site"', "Site", "userId")).toBe(false);
    // An alias of another table.
    expect(usesColumn('SELECT "t0"."userId" FROM "public"."ApiKey" AS "t0"', "Site", "userId")).toBe(false);
  });

  it("recognizes inserts into a table, and only that table", () => {
    expect(insertsInto(SITE_CREATE, "Site")).toBe(true);
    expect(insertsInto('INSERT INTO "public"."SiteMember" ("id") VALUES ($1)', "Site")).toBe(false);
  });
});
