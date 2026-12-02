/** Coarse classes for "not tested" reasons, shared by the coverage and evaluation scripts. */
export function reasonClass(reason: string): string {
  if (/Crashpad compiles with/.test(reason)) return "builder library version differs";
  if (/middleware/.test(reason)) return "Prisma middleware ($use)";
  if (/query component|result component|extended with|extension/.test(reason)) return "Prisma Client extension that can change calls";
  if (/PrismaClient is created with the option/.test(reason)) return "PrismaClient options that change queries";
  if (/Prisma \d+\.\d+\.\d+:|@prisma\/client version|several @prisma\/client|exact @prisma\/client/.test(reason)) return "Prisma version unsupported or not resolved";
  if (/Prisma schema|schemas were found|datasource/.test(reason)) return "schema not found, ambiguous or unsupported";
  if (/installing Prisma|prisma generate|Prisma runner/.test(reason)) return "Prisma toolchain failure";
  if (/Prisma Client rejected the reconstructed arguments/.test(reason)) return "Prisma rejected the reconstructed arguments";
  if (/runtime inputs can't be chosen: .*whole (where|filter)/.test(reason)) return "inputs: whole filter only known at runtime";
  if (/runtime inputs can't be chosen: .*whole data|nested write only known/.test(reason)) return "inputs: whole data object only known at runtime";
  if (/runtime inputs can't be chosen: .*selection|ordering only known/.test(reason)) return "inputs: selection or ordering only known at runtime";
  if (/runtime inputs can't be chosen|choosing inputs failed/.test(reason)) return "inputs: other runtime value Crashpad can't type";
  if (/no model for client property/.test(reason)) return "client property isn't a model in the schema";
  if (/chooses between query parts at runtime/.test(reason)) return "arguments: query parts chosen at runtime (conditional)";
  if (/spreads/.test(reason)) return "arguments: spread of a runtime value";
  if (/computed key/.test(reason)) return "arguments: computed key only known at runtime";
  if (/whole argument/.test(reason)) return "arguments: whole argument only known at runtime";
  if (/model is chosen at runtime/.test(reason)) return "arguments: model chosen at runtime";
  if (/more than one argument/.test(reason)) return "arguments: unusual call shape";
  if (/can't be reconstructed/.test(reason)) return "arguments: other reconstruction failure";
  if (/Prisma\.sql|composed at runtime|built at runtime/.test(reason)) return "SQL composed at runtime";
  return "other";
}
