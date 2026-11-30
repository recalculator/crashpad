import { integer, pgTable, serial, text, timestamp } from "drizzle-orm/pg-core";

export const orgs = pgTable("orgs", {
  id: serial("id").primaryKey(),
  name: text("name").notNull(),
});

export const members = pgTable("members", {
  id: serial("id").primaryKey(),
  displayName: text("display_name").notNull(),
  orgId: integer("org_id").references(() => orgs.id),
  createdAt: timestamp("created_at").defaultNow(),
});
