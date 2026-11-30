import { Pool } from "pg";

export const pool = new Pool({ connectionString: process.env.DATABASE_URL });

/** Every query goes through here. */
export async function query(text: string, params?: unknown[]) {
  const started = Date.now();
  const res = await pool.query(text, params);
  console.log("query", Date.now() - started);
  return res;
}
