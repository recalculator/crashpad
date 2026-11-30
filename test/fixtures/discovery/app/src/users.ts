import { pool, query } from "@/db";
import { ACTIVE_USERS } from "./sql-constants";

export async function getUser(id: number) {
  const { rows } = await pool.query("SELECT id, email, \"displayName\" FROM users WHERE id = $1", [id]);
  return rows[0];
}

export async function activeUsers() {
  return pool.query(ACTIVE_USERS);
}

export async function rename(id: number, name: string) {
  return query("UPDATE users SET email = $2 WHERE id = $1 RETURNING id", [id, name]);
}

export async function countByStatus() {
  return pool.query({ text: "SELECT status, count(*) FROM orders WHERE status = $1 GROUP BY status", values: ["paid"] });
}

export async function anyTable(table: string) {
  return pool.query(`SELECT * FROM ${table}`);
}

export async function withClient() {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("DELETE FROM sessions WHERE expires_at < now()");
  } finally {
    client.release();
  }
}
