import { Kysely, PostgresDialect, sql } from "kysely";
import { Pool } from "pg";

interface DB { person: { id: number; first_name: string; age: number } }

export const db = new Kysely<DB>({ dialect: new PostgresDialect({ pool: new Pool() }) });

export async function adults(minAge: number) {
  return db.selectFrom("person").select(["id", "first_name"]).where((eb) => eb.and([eb("age", ">=", minAge), eb("first_name", "is not", null)])).execute();
}

export async function addPerson(name: string) {
  return db.insertInto("person").values({ first_name: name, age: 30 }).returning("id").executeTakeFirstOrThrow();
}

export async function oldest() {
  return sql<{ n: number }>`SELECT max(age) AS n FROM person`.execute(db);
}

export async function byName(name: string, sort: "asc" | "desc") {
  return db.selectFrom("person").selectAll().where("first_name", "=", name).orderBy("id", sort === "asc" ? "asc" : "desc").execute();
}
