import { and, desc, eq, sql } from "drizzle-orm";
import { db } from "./db";
import { members, orgs } from "./schema";

export async function membersOf(orgId: number) {
  return db.select({ id: members.id, name: members.displayName }).from(members).innerJoin(orgs, eq(orgs.id, members.orgId)).where(and(eq(members.orgId, orgId), eq(orgs.name, "acme"))).orderBy(desc(members.id)).limit(10);
}

export async function addMember(name: string) {
  return await db.insert(members).values({ displayName: name, orgId: 1 }).returning({ id: members.id });
}

export async function rawCount(orgId: number) {
  return db.execute(sql`SELECT count(*) FROM ${members} WHERE ${members.orgId} = ${orgId}`);
}

export async function search(term?: string) {
  let q = db.select().from(members);
  if (term) q = q.where(eq(members.displayName, term)) as typeof q;
  return q;
}

export async function firstMember(id: number) {
  return db.query.members.findFirst({ where: eq(members.id, id), columns: { id: true, displayName: true } });
}

export async function moveAll(from: number, to: number) {
  await db.transaction(async (tx) => {
    await tx.update(members).set({ orgId: to }).where(eq(members.orgId, from));
  });
}
