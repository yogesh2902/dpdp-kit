import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { initConfig, planInit, runInit } from "../src/init.js";
import { audit, checkSchema, type DpdpConfig, defineConfig, sqlSchema } from "../src/index.js";
import { loadConfig, loadSchema, runAudit } from "../src/run-audit.js";

const root = resolve(import.meta.dirname, "..");
const supabase = resolve(import.meta.dirname, "fixtures/supabase");
const migrations = join(supabase, "migrations");
const tmp = () => mkdtempSync(join(tmpdir(), "dpdp-kit-sql-"));
const table = (schema: ReturnType<typeof sqlSchema>, name: string) => schema.tables.find((t) => t.name === name);
const codes = (issues: ReturnType<typeof checkSchema>) => issues.map((i) => `${i.level}:${i.code}:${i.path}`).sort();

async function run(fn: typeof runAudit, argv: string[], cwd: string) {
  const lines: string[] = [];
  const code = await fn(argv, cwd, (l) => lines.push(l));
  return { code, out: lines.join("\n") };
}

describe("sqlSchema: a Supabase project's migrations", () => {
  it("reads the tables the migrations build, and nothing in functions, policies, do blocks or comments", async () => {
    const schema = await loadSchema(migrations);
    expect(schema.tables.map((t) => t.name)).toEqual(["profiles", "orders"]);
  });

  it("reads columns, NOT NULL, primary keys and the reference to auth.users", async () => {
    const profiles = table(await loadSchema(migrations), "profiles")!;
    expect(profiles.columns.map((c) => c.name)).toEqual(["id", "full_name", "username", "email", "date_of_birth", "avatar_url", "updated_at", "phone"]);
    expect(profiles.columns.find((c) => c.name === "id")).toEqual({ name: "id", notNull: true, type: "other", sqlType: "uuid", primaryKey: true });
    expect(profiles.columns.find((c) => c.name === "email")).toEqual({ name: "email", notNull: true, type: "string", sqlType: "text" });
    expect(profiles.columns.find((c) => c.name === "full_name")?.notNull).toBe(false);
    expect(profiles.columns.find((c) => c.name === "updated_at")).toMatchObject({ notNull: true, sqlType: "timestamp with time zone" });
    // added later with ADD COLUMN IF NOT EXISTS; the second email is ignored, so email stays NOT NULL
    expect(profiles.columns.find((c) => c.name === "phone")).toEqual({ name: "phone", notNull: false, type: "string", sqlType: "text" });
    expect(profiles.references).toEqual([{ columns: ["id"], table: "auth.users", onDelete: "cascade" }]); // no columns: the primary key
  });

  it("follows constraints dropped and added again, and columns added in one ALTER", async () => {
    const orders = table(await loadSchema(migrations), "orders")!;
    expect(orders.columns.map((c) => c.name)).toEqual(["id", "user_id", "shipping_address", "total", "note", "created_at", "gst_invoice_no", "coupon_code"]);
    expect(orders.columns.find((c) => c.name === "id")).toMatchObject({ notNull: true, type: "number", sqlType: "bigint" });
    expect(orders.columns.find((c) => c.name === "total")).toMatchObject({ notNull: true, type: "number", sqlType: "numeric(10,2)" });
    expect(orders.references).toEqual([{ columns: ["user_id"], table: "profiles", targetColumns: ["id"], onDelete: "restrict" }]);
  });

  it("reads one .sql file too", async () => {
    const schema = await loadSchema(join(migrations, "20240101000000_init.sql"));
    expect(table(schema, "profiles")?.columns.map((c) => c.name)).not.toContain("phone");
  });
});

describe("sqlSchema: statements", () => {
  it("keeps quoted names' case, lowercases bare ones, and names tables outside public with their schema", () => {
    const schema = sqlSchema(`
      CREATE TABLE "Users" ("phoneNumber" TEXT NOT NULL, Email VARCHAR(255));
      CREATE TABLE billing.invoices (id serial, user_id integer REFERENCES "Users" ON DELETE SET NULL, amount double precision);
    `);
    expect(schema.tables.map((t) => t.name)).toEqual(["Users", "billing.invoices"]);
    expect(table(schema, "Users")?.columns).toEqual([
      { name: "phoneNumber", notNull: true, type: "string", sqlType: "text" },
      { name: "email", notNull: false, type: "string", sqlType: "varchar(255)" },
    ]);
    expect(table(schema, "billing.invoices")?.columns.map((c) => [c.name, c.notNull, c.type])).toEqual([
      ["id", true, "number"],
      ["user_id", false, "number"],
      ["amount", false, "number"],
    ]);
    expect(table(schema, "billing.invoices")?.references).toEqual([{ columns: ["user_id"], table: "Users", onDelete: "set null" }]);
  });

  it("skips defaults, checks, generated columns, collations and table constraints without losing columns", () => {
    const schema = sqlSchema(`
      create table if not exists people (
        id uuid default gen_random_uuid() primary key,
        name text collate "C" not null check (length(name) > 0),
        nickname text default null,
        balance int default -1 not null,
        tags text[] default '{}'::text[],
        search tsvector generated always as (to_tsvector('simple', name)) stored,
        org_id uuid,
        team_id uuid,
        constraint people_org_fk foreign key (org_id, team_id) references orgs (id, team) on update cascade on delete cascade deferrable initially deferred,
        unique (name, org_id),
        exclude using gist (org_id with =)
      );
    `);
    expect(table(schema, "people")?.columns.map((c) => [c.name, c.notNull, c.type])).toEqual([
      ["id", true, "other"],
      ["name", true, "string"],
      ["nickname", false, "string"],
      ["balance", true, "number"],
      ["tags", false, "other"],
      ["search", false, "other"],
      ["org_id", false, "other"],
      ["team_id", false, "other"],
    ]);
    expect(table(schema, "people")?.references).toEqual([{ columns: ["org_id", "team_id"], table: "orgs", targetColumns: ["id", "team"], onDelete: "cascade" }]);
  });

  it("reads a schema dump (supabase db dump), with quoted type names and constraints added after the table", () => {
    const schema = sqlSchema(`
      SET statement_timeout = 0;
      CREATE TABLE IF NOT EXISTS "public"."todos" ("id" bigint NOT NULL, "user_id" "uuid" NOT NULL, "task" "text", "phone" character varying(15));
      ALTER TABLE "public"."todos" OWNER TO "postgres";
      ALTER TABLE "public"."todos" ALTER COLUMN "id" ADD GENERATED BY DEFAULT AS IDENTITY (SEQUENCE NAME "public"."todos_id_seq" START WITH 1);
      ALTER TABLE ONLY "public"."todos" ADD CONSTRAINT "todos_pkey" PRIMARY KEY ("id");
      ALTER TABLE ONLY "public"."todos" ADD CONSTRAINT "todos_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "auth"."users"("id") ON DELETE CASCADE;
      CREATE POLICY "Own todos" ON "public"."todos" FOR SELECT USING (("auth"."uid"() = "user_id"));
      GRANT ALL ON TABLE "public"."todos" TO "anon";
    `);
    expect(table(schema, "todos")?.columns.map((c) => [c.name, c.notNull, c.type])).toEqual([
      ["id", true, "number"],
      ["user_id", true, "other"],
      ["task", false, "string"],
      ["phone", false, "string"],
    ]);
    expect(table(schema, "todos")?.references).toEqual([{ columns: ["user_id"], table: "auth.users", targetColumns: ["id"], onDelete: "cascade" }]);
  });

  it("ignores semicolons and SQL inside strings, dollar quotes and comments", () => {
    const schema = sqlSchema(`
      -- create table a (x text);
      create table notes (body text default 'a; create table b (y text);', esc text default E'it\\'s; fine');
      create function f() returns void as $body$ create table c (z text); $body$ language sql;
      comment on column notes.body is 'Free text; may hold names';
      /* create table d (w text); */
    `);
    expect(schema.tables.map((t) => t.name)).toEqual(["notes"]);
    expect(table(schema, "notes")?.columns.map((c) => c.name)).toEqual(["body", "esc"]);
  });

  it("applies ALTER TABLE changes in order: rename, drop, NOT NULL, type, and DROP TABLE", () => {
    const schema = sqlSchema(`
      create table users (id bigint primary key, mobile text, nick text, age text);
      create table addresses (id bigint, user_id bigint references users (id), line1 text);
      alter table users rename column mobile to phone;
      alter table only public.users alter column phone set not null, drop column nick;
      alter table users alter column age type integer using age::integer;
      alter table users rename to customers;
      alter table addresses alter column line1 set data type varchar(200), alter column line1 drop not null;
      create table scratch (email text);
      drop table if exists scratch, nothing cascade;
      create table if not exists customers (other text);
    `);
    expect(schema.tables.map((t) => t.name)).toEqual(["customers", "addresses"]);
    expect(table(schema, "customers")?.columns.map((c) => [c.name, c.notNull, c.sqlType])).toEqual([
      ["id", true, "bigint"],
      ["phone", true, "text"],
      ["age", false, "integer"],
    ]);
    expect(table(schema, "addresses")?.references).toEqual([{ columns: ["user_id"], table: "customers", targetColumns: ["id"] }]);
    expect(table(schema, "addresses")?.columns.find((c) => c.name === "line1")).toMatchObject({ type: "string", sqlType: "varchar(200)" });
  });

  it("reads SQLite and MySQL table definitions", () => {
    const schema = sqlSchema(`
      CREATE TABLE IF NOT EXISTS users (id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT NOT NULL UNIQUE, key TEXT);
      CREATE TABLE \`leads\` (
        \`id\` int unsigned NOT NULL AUTO_INCREMENT,
        \`phone\` varchar(20) NOT NULL COMMENT 'mobile; with country code',
        PRIMARY KEY (\`id\`),
        KEY \`leads_phone\` (\`phone\`)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
    `);
    expect(table(schema, "users")?.columns.map((c) => [c.name, c.notNull])).toEqual([
      ["id", true],
      ["email", true],
      ["key", false],
    ]);
    expect(table(schema, "leads")?.columns.map((c) => [c.name, c.notNull, c.type])).toEqual([
      ["id", true, "number"],
      ["phone", true, "string"],
    ]);
  });

  it("reads the Next.js example's SQLite tables as SQLite itself does", () => {
    const source = readFileSync(join(root, "examples/next-app/lib/db.ts"), "utf8");
    const ddl = /db\.exec\(`(CREATE TABLE[\s\S]*?)`\)/.exec(source)![1]!;
    const db = new DatabaseSync(":memory:");
    db.exec(ddl);
    const columns = (name: string) =>
      (db.prepare(`PRAGMA table_info(${name})`).all() as { name: string; notnull: number; pk: number }[]).map((c) => [c.name, c.notnull === 1 || c.pk === 1]);
    const schema = sqlSchema(ddl);
    expect(schema.tables.map((t) => t.name)).toEqual(["users", "orders"]);
    for (const t of schema.tables) expect(t.columns.map((c) => [c.name, c.notNull])).toEqual(columns(t.name));
  });
});

describe("audit --schema with plain SQL", () => {
  const config = defineConfig({
    fiduciary: { name: "Yum", grievanceUrl: "https://example.com/grievance", dpo: "dpo@example.com" },
    purposes: {
      account: { basis: "consent", retain: "while-active", description: "Your account" },
      orders: { basis: "legitimate-use", legitimateUse: "7(a)", retain: "while-active", description: "Delivering your orders" },
    },
    data: {
      profiles: {
        table: "profiles",
        subject: "id",
        fields: {
          full_name: { category: "identity", purposes: ["account"] },
          email: { category: "contact", purposes: ["account"] }, // NOT NULL, erased to NULL by default
          date_of_birth: { category: "identity", purposes: ["account"], erase: { value: "redacted" } },
          whatsapp: { category: "contact", purposes: ["account"] }, // no such column
        },
      },
      orders: {
        table: "orders",
        subject: "user_id",
        fields: { shipping_address: { category: "contact", purposes: ["orders"], erase: "redact" } },
      },
    },
    notPersonal: ["profiles.username"],
    minimumRetention: "1y",
  }) as DpdpConfig<string>;

  it("flags unmapped personal columns, stale map entries, and erase settings the columns can't take", async () => {
    expect(codes(checkSchema(config, await loadSchema(migrations)))).toEqual(
      [
        "error:erase-not-null:data.profiles.fields.email.erase",
        "error:unknown-column:data.profiles.fields.whatsapp",
        "error:unmapped-personal-column:schema.profiles.phone",
        "warning:unmapped-personal-column:schema.profiles.avatar_url",
      ].sort(),
    );
  });

  it("runs from the command line on a folder of migrations", async () => {
    const dir = tmp();
    cpSync(supabase, join(dir, "supabase"), { recursive: true });
    const file = join(dir, "dpdp.config.ts");
    writeFileSync(file, `export default ${JSON.stringify(config)};\n`);
    const { code, out } = await run(runAudit, ["--schema", "supabase/migrations"], dir);
    expect(code).toBe(1);
    expect(out).toContain("schema.profiles.phone");
    expect(out).toContain("profiles.email is NOT NULL");
  });

  it("says when the SQL creates no tables", async () => {
    const dir = tmp();
    writeFileSync(join(dir, "seed.sql"), "insert into profiles (id) values ('x');\n");
    await expect(loadSchema(join(dir, "seed.sql"))).rejects.toThrow(/no CREATE TABLE statements/);
  });
});

describe("a Supabase folder with Edge Functions", () => {
  const imported = () => (globalThis as Record<string, unknown>).__dpdpEdgeFunctionImported;

  it("reads supabase/ as SQL, says how to read code instead, and never imports the functions", async () => {
    const lines: string[] = [];
    const schema = await loadSchema(supabase, (l) => lines.push(l));
    expect(schema.tables.map((t) => t.name)).toEqual(["profiles", "orders"]);
    expect(lines).toEqual([]); // Edge Functions don't count as schema code
    expect(imported()).toBeUndefined();
  });

  it("says when a folder with SQL also holds code it didn't run", async () => {
    const dir = tmp();
    cpSync(migrations, join(dir, "db/migrations"), { recursive: true });
    writeFileSync(join(dir, "db/schema.ts"), 'throw new Error("ran schema.ts");\n');
    const lines: string[] = [];
    expect((await loadSchema(join(dir, "db"), (l) => lines.push(l))).tables.map((t) => t.name)).toEqual(["profiles", "orders"]);
    expect(lines.join("\n")).toMatch(/as SQL .*point --schema at the file that defines them, e\.g\. .*schema\.ts/);
  });

  it("refuses to import an Edge Function, even when pointed at one", async () => {
    await expect(loadSchema(join(supabase, "functions/notify-everyone/index.ts"))).rejects.toThrow(/is a Supabase Edge Function/);
    await expect(loadSchema(join(supabase, "functions"))).rejects.toThrow(/is a Supabase Edge Function/);
    expect(imported()).toBeUndefined();
  });

  it("audits supabase/ from the command line, and init finds .sql files kept in supabase/ itself", async () => {
    const dir = tmp();
    cpSync(join(supabase, "functions"), join(dir, "supabase/functions"), { recursive: true });
    cpSync(join(migrations, "20240101000000_init.sql"), join(dir, "supabase/app-schema.sql"));
    writeFileSync(join(dir, "dpdp.config.ts"), `export default ${JSON.stringify({ fiduciary: { name: "Yum" }, purposes: { account: { basis: "consent", retain: "while-active" } }, data: {} })};\n`);
    const { out } = await run(runAudit, ["--schema", "supabase"], dir);
    expect(out).toContain("schema.profiles.email");
    const lines: string[] = [];
    expect(await runInit(["--stdout"], dir, (l) => lines.push(l))).toBe(0);
    expect(lines.join("\n")).toContain("started this from supabase,");
    expect(imported()).toBeUndefined();
  });
});

describe("tables Supabase manages", () => {
  const base = {
    fiduciary: { name: "Yum" },
    purposes: { account: { basis: "consent", retain: "while-active" } },
    notPersonal: ["profiles.*", "orders.*"],
  } as const;
  const check = async (data: DpdpConfig<string>["data"]) => codes(checkSchema({ ...base, data } as unknown as DpdpConfig<string>, await loadSchema(migrations)));

  it("doesn't look for auth.users or storage.objects, which the project's SQL never creates", async () => {
    expect(
      await check({
        google_account: { table: "auth.users", subject: "id", fields: { email: { category: "contact", purposes: ["account"] } } },
        avatars: { table: "storage.objects", subject: "owner", fields: { name: { category: "identity", purposes: ["account"] } } },
      }),
    ).toEqual([]);
  });

  it("still fails on a mistyped table in a schema the SQL defines", async () => {
    const field = { full_name: { category: "identity", purposes: ["account"] } };
    expect(await check({ p: { table: "public.profiles", subject: "id", fields: field } })).toEqual([]);
    expect(await check({ p: { table: "public.profile", subject: "id", fields: field } })).toEqual(["error:unknown-table:data.p.table"]);
    expect(await check({ p: { table: "profile", subject: "id", fields: field } })).toEqual(["error:unknown-table:data.p.table"]);
    const schema = sqlSchema("create schema if not exists private; create table public.users (id uuid);");
    expect(schema.schemas).toEqual(["public", "private"]);
    expect(codes(checkSchema({ ...base, notPersonal: [], data: { x: { table: "private.users", subject: "id", fields: {} } } } as unknown as DpdpConfig<string>, schema))).toEqual([
      "error:unknown-table:data.x.table",
      "warning:unmapped-linked-table:schema.users",
    ]);
  });

  it("knows deleting an account deletes the auth.users row, so a held table must not cascade from it", async () => {
    const schema = sqlSchema(`
      create table public.invoices (id bigint primary key, user_id uuid not null references auth.users on delete cascade, gstin text);
    `);
    const config = {
      ...base,
      notPersonal: [],
      data: {
        account: { table: "auth.users", subject: "id", fields: { email: { category: "contact", purposes: ["account"] } } },
        invoices: { table: "invoices", subject: "user_id", fields: {}, legalHold: { reason: "GST", keep: "8y", then: "anonymise" } },
      },
    } as unknown as DpdpConfig<string>;
    expect(codes(checkSchema(config, schema))).toEqual(["error:held-rows-cascade:schema.invoices.user_id"]);
  });
});

describe("dpdp-kit init from plain SQL", () => {
  it("links profiles to auth.users, and the config it writes passes the audit", async () => {
    const schema = await loadSchema(migrations);
    const plan = planInit(schema);
    expect(Object.fromEntries(plan.tables.map((t) => [t.table.name, t.subject?.name]))).toEqual({ profiles: "id", orders: "user_id" });
    const text = initConfig(schema, { name: "Yum" });
    expect(text).toContain("date_of_birth: { category: \"identity\", purposes: [\"account\"], childSignal: true");
    const dir = tmp();
    const file = join(dir, "dpdp.config.ts");
    writeFileSync(file, text.replace(`from "dpdp-kit"`, `from ${JSON.stringify(join(root, "src/index.ts"))}`));
    const loaded = await loadConfig(file);
    const errors = [...audit(loaded), ...checkSchema(loaded, schema)].filter((i) => i.level === "error");
    expect(errors).toEqual([]);
  });

  it("finds supabase/migrations on its own", async () => {
    const dir = tmp();
    cpSync(supabase, join(dir, "supabase"), { recursive: true });
    const lines: string[] = [];
    const code = await runInit(["--stdout"], dir, (l) => lines.push(l));
    expect(code).toBe(0);
    expect(lines.join("\n")).toContain("started this from supabase/migrations");
    expect(lines.join("\n")).toContain('profiles: {\n      table: "profiles",\n      subject: "id",');
  });
});
