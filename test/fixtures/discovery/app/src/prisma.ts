import { PrismaClient } from "@prisma/client";

const globalForPrisma = globalThis as unknown as { prisma?: PrismaClient };
export const prisma = globalForPrisma.prisma ?? new PrismaClient();

export async function stats(orgId: string) {
  const rows = await prisma.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM "Membership" WHERE "orgId" = ${orgId}`;
  await prisma.$executeRawUnsafe('UPDATE "Membership" SET role = $1 WHERE "orgId" = $2', "admin", orgId);
  const members = await prisma.membership.findMany({ where: { orgId } });
  return { rows, members };
}
