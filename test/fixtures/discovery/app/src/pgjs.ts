import postgres from "postgres";

const sql = postgres(process.env.DATABASE_URL!);

export const recent = (since: Date) => sql`SELECT id, total FROM orders WHERE created_at > ${since} LIMIT ${50}`;
export const raw = () => sql.unsafe("SELECT count(*) FROM orders");
export const dyn = (cols: string[]) => sql`SELECT ${sql(cols)} FROM orders`;
