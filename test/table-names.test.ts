// Schema-qualified table names (`auth.users`, `billing.invoices`) in the data map: each part is
// quoted on its own, so the database finds table users in schema auth, not a table named "auth.users".
import { DatabaseSync } from "node:sqlite";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { describe, expect, it } from "vitest";
import { drizzleData } from "../src/drizzle.js";
import { mysqlData } from "../src/mysql.js";
import { postgresData, type SqlQuery } from "../src/postgres.js";
import { nameParts, tableIdent } from "../src/sql-rows.js";
import { sqliteData } from "../src/sqlite.js";

describe("table names with a schema", () => {
  it("splits at dots outside quotes", () => {
    expect(nameParts("users", '"')).toEqual(["users"]);
    expect(nameParts("auth.users", '"')).toEqual(["auth", "users"]);
    expect(nameParts('"auth"."users"', '"')).toEqual(["auth", "users"]);
    expect(nameParts('"my.table"', '"')).toEqual(["my.table"]);
    expect(nameParts('billing."Invoices ""2024"""', '"')).toEqual(["billing", 'Invoices "2024"']);
    expect(nameParts("`shop`.`orders`", "`")).toEqual(["shop", "orders"]);
  });

  it("quotes each part", () => {
    expect(tableIdent("users", '"')).toBe('"users"');
    expect(tableIdent("Users", '"')).toBe('"Users"'); // as before: case kept
    expect(tableIdent("auth.users", '"')).toBe('"auth"."users"');
    expect(tableIdent('"auth"."users"', '"')).toBe('"auth"."users"');
    expect(tableIdent('"my.table"', '"')).toBe('"my.table"');
    expect(tableIdent("shop.orders", "`")).toBe("`shop`.`orders`");
  });
});

/** A query function that records the SQL and answers with one row. */
function recorder() {
  const sql: string[] = [];
  const query = async (text: string) => {
    sql.push(text);
    return [{ one: 1 }];
  };
  return { sql, query };
}

describe("the generated SQL", () => {
  it("postgresData", async () => {
    const { sql, query } = recorder();
    const data = postgresData(query as SqlQuery);
    await data.read("auth.users", "id", "u1", ["email"]);
    await data.eraseFields("auth.users", "id", "u1", ["email"]);
    await data.updateFields!("auth.users", "id", "u1", { email: "a@b.in" });
    await data.deleteRows("auth.users", "id", "u1");
    await data.read("users", "id", "u1", ["email"]);
    expect(sql).toEqual([
      'SELECT "email" AS "email" FROM "auth"."users" WHERE "id" = $1',
      expect.stringMatching(/^UPDATE "auth"\."users" SET /),
      expect.stringMatching(/^UPDATE "auth"\."users" SET /),
      'DELETE FROM "auth"."users" WHERE "id" = $1 RETURNING 1 AS one',
      'SELECT "email" AS "email" FROM "users" WHERE "id" = $1',
    ]);
  });

  it("mysqlData", async () => {
    const { sql, query } = recorder();
    const data = mysqlData(query);
    await data.read("shop.orders", "user_id", "u1", ["address"]);
    await data.deleteRows("shop.orders", "user_id", "u1");
    expect(sql[0]).toMatch(/ FROM `shop`\.`orders` WHERE /);
    expect(sql[1]).toMatch(/^DELETE FROM `shop`\.`orders` WHERE /);
  });

  it("sqliteData", async () => {
    const { sql, query } = recorder();
    const data = sqliteData(query);
    await data.read("main.users", "id", "u1", ["email"]);
    expect(sql[0]).toBe('SELECT "email" AS "email" FROM "main"."users" WHERE "id" = ?');
  });
});

describe("on databases with schemas", () => {
  const setup = `
    CREATE SCHEMA auth;
    CREATE TABLE auth.users (id text PRIMARY KEY, email text, phone text);
    CREATE TABLE "my.table" (id text PRIMARY KEY, email text);
    INSERT INTO auth.users VALUES ('u1', 'u1@example.com', '+919800000001'), ('u2', 'u2@example.com', NULL);
    INSERT INTO "my.table" VALUES ('u1', 'u1@example.com');
  `;

  for (const [name, make] of [
    ["postgresData", (client: PGlite) => postgresData(async (text, params) => (await client.query<Record<string, unknown>>(text, [...params])).rows)],
    ["drizzleData", (client: PGlite) => drizzleData(drizzle(client))],
  ] as const) {
    it(`${name} reads, erases, corrects and deletes rows of auth.users (PGlite)`, async () => {
      const client = new PGlite();
      await client.exec(setup);
      const data = make(client);
      expect(await data.read("auth.users", "id", "u1", ["email", "phone"])).toEqual([{ email: "u1@example.com", phone: "+919800000001" }]);
      expect(await data.eraseFields("auth.users", "id", "u1", ["phone"])).toBe(1);
      expect(await data.updateFields!("auth.users", "id", "u1", { email: "new@example.com" })).toBe(1);
      expect(await data.read('"auth"."users"', "id", "u1", ["email", "phone"])).toEqual([{ email: "new@example.com", phone: null }]);
      expect(await data.read('"my.table"', "id", "u1", ["email"])).toEqual([{ email: "u1@example.com" }]);
      expect(await data.deleteRows("auth.users", "id", "u1")).toBe(1);
      expect((await client.query("SELECT id FROM auth.users")).rows).toEqual([{ id: "u2" }]);
      await client.close();
    });
  }

  it("sqliteData reads and deletes rows of a table in an attached database", async () => {
    const db = new DatabaseSync(":memory:");
    db.exec(`ATTACH DATABASE ':memory:' AS app; CREATE TABLE app.users (id text PRIMARY KEY, email text); INSERT INTO app.users VALUES ('u1', 'u1@example.com');`);
    const data = sqliteData(db);
    expect(await data.read("app.users", "id", "u1", ["email"])).toEqual([{ email: "u1@example.com" }]);
    expect(await data.deleteRows("app.users", "id", "u1")).toBe(1);
  });
});
