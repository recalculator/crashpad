import { pool } from "../src/db";
export const t = () => pool.query("SELECT 42");
