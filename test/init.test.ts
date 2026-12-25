import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { PGlite } from "@electric-sql/pglite";
import { describe, expect, it } from "vitest";
import { audit } from "../src/audit.js";
import { DPDP_DDL } from "../src/drizzle.js";
import { createDpdp, sqlSchema } from "../src/index.js";
import { initConfig, planInit, runInit } from "../src/init.js";
import { postgresData, postgresStore } from "../src/postgres.js";
import { loadConfig, loadSchema, runAudit } from "../src/run-audit.js";
import { checkSchema, type Schema } from "../src/schema-check.js";

const root = resolve(import.meta.dirname, "..");
const fixtures = resolve(import.meta.dirname, "fixtures");
const tmp = () => mkdtempSync(join(tmpdir(), "dpdp-kit-init-"));

async function run(fn: typeof runInit, argv: string[], cwd: string) {
  const lines: string[] = [];
  const code = await fn(argv, cwd, (l) => lines.push(l));
  return { code, out: lines.join("\n") };
}

/** Save a generated config where jiti can load it, importing dpdp-kit from the source. */
function save(text: string, dir = tmp()) {
  const file = join(dir, "dpdp.config.ts");
  writeFileSync(file, text.replace(`from "dpdp-kit"`, `from ${JSON.stringify(join(root, "src/index.ts"))}`));
  return file;
}

/** Generate from a schema file, then audit the result against the same file. */
async function generateAndAudit(schemaFile: string) {
  const text = initConfig(await loadSchema(schemaFile), { name: "Acme" });
  const file = save(text);
  const result = await run(runAudit, ["--config", file, "--schema", schemaFile], root);
  return { text, ...result };
}

/** The Next.js example's tables, read from the SQL in its lib/db.ts. */
function nextAppSchema(): Schema {
  const source = readFileSync(join(root, "examples/next-app/lib/db.ts"), "utf8");
  const ddl = /db\.exec\(`(CREATE TABLE[\s\S]*?)`\)/.exec(source)?.[1];
  if (!ddl) throw new Error("No CREATE TABLE in examples/next-app/lib/db.ts");
  const db = new DatabaseSync(":memory:");
  db.exec(ddl);
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[];
  return {
    tables: tables.map(({ name }) => ({
      name,
      columns: (db.prepare(`PRAGMA table_info(${name})`).all() as { name: string; type: string; notnull: number; pk: number }[]).map((c) => ({
        name: c.name,
        notNull: c.notnull === 1 || c.pk === 1,
        type: c.type === "text" ? "string" : c.type === "integer" ? "number" : "other",
      })),
    })),
  };
}

describe("dpdp-kit init: the generated config passes the audit", () => {
  for (const [label, schema] of [
    ["the Drizzle fixture", "test/fixtures/schema.ts"],
    ["the Prisma fixture", "test/fixtures/schema.prisma"],
    ["the Mongoose fixture", "test/fixtures/models.ts"],
    ["examples/prisma-express", "examples/prisma-express/prisma/schema.prisma"],
    ["examples/mongoose-express", "examples/mongoose-express/src/models.ts"],
  ] as const) {
    it(`from ${label}, with no errors`, async () => {
      const { code, out, text } = await generateAndAudit(join(root, schema));
      expect(out).not.toContain("✖ error");
      expect(out).toMatch(/0 error\(s\)/);
      expect(code).toBe(0);
      expect(text).toContain('account: { basis: "consent", retain: "while-active"');
    });
  }

  it("from examples/next-app (plain SQLite tables), with no errors", async () => {
    const schema = nextAppSchema();
    const text = initConfig(schema, { name: "Chai & Co" });
    const config = await loadConfig(save(text));
    const errors = [...audit(config), ...checkSchema(config, schema)].filter((i) => i.level === "error");
    expect(errors).toEqual([]);
    expect(config.data.users?.subject).toBe("id");
    expect(config.data.orders?.subject).toBe("user_id");
    expect(Object.keys(config.data.users?.fields ?? {})).toEqual(["name", "phone", "email", "city"]);
  });

  it("maps the example shop the way a person would", async () => {
    const { text } = await generateAndAudit(join(root, "examples/prisma-express/prisma/schema.prisma"));
    expect(text).toContain('fiduciary: {\n    name: "Acme"');
    expect(text).toContain('minimumRetention: "1y"');
    // NOT NULL text is redacted; a NOT NULL email gets a placeholder per person, as it's often UNIQUE.
    expect(text).toContain('phone: { category: "contact", purposes: ["account"], erase: "redact" },');
    expect(text).toContain("email: { category: \"contact\", purposes: [\"account\"], erase: { value: ({ subjectId }) => `erased-${subjectId}@invalid` } },");
    expect(text).toContain('name: { category: "identity", purposes: ["account"], erase: "redact" }, // TODO: confirm this is personal data');
    expect(text).toMatch(/orders: \{\n\s+table: "orders",\n\s+subject: "user_id",/);
    // dpdp-kit's own tables are left alone; grievance, DPO, security and rights.how stay honest warnings.
    expect(text).not.toContain("dpdp_");
    expect(text).not.toMatch(/grievanceUrl|dpo:|security:|how:|protect:/);
  });
});

describe("dpdp-kit init: subjects, erase and children", () => {
  const prisma = `
model User {
  id            String   @id
  email         String   @unique
  dateOfBirth   DateTime @map("date_of_birth")
  age           Int
  aadhaarNumber String?  @map("aadhaar_number")
  verified      Boolean
  @@map("users")
}
model Order {
  id      String  @id
  buyerId String  @map("buyer_id")
  buyer   User    @relation(fields: [buyerId], references: [id])
  address String?
  @@map("orders")
}
model Session {
  id        String @id
  ownerId   String @map("owner_user_id")
  ipAddress String @map("ip_address")
}
model Lead {
  id    String  @id
  email String
  name  String?
  @@map("leads")
}
model Product {
  id   String @id
  name String
  @@map("products")
}
`;

  it("finds whose rows they are, picks erase settings the columns take, and marks child signals", async () => {
    const dir = tmp();
    const schemaFile = join(dir, "schema.prisma");
    writeFileSync(schemaFile, prisma);
    const { code, out, text } = await generateAndAudit(schemaFile);
    expect(out).toMatch(/0 error\(s\)/);
    expect(code).toBe(0);
    // An honest warning, not a silenced one: the kit doesn't claim the Aadhaar number is protected.
    expect(out).toContain("data.users.fields.aadhaar_number.protect");

    const plan = planInit(await loadSchema(schemaFile));
    const subjects = Object.fromEntries(plan.tables.map((t) => [t.table.name, t.subject?.name]));
    expect(subjects).toEqual({ users: "id", orders: "buyer_id", Session: "owner_user_id", leads: undefined, products: undefined });

    expect(text).toContain('date_of_birth: { category: "identity", purposes: ["account"], childSignal: true, erase: "redact" }, // TODO: date_of_birth is NOT NULL');
    expect(text).toContain('age: { category: "identity", purposes: ["account"], childSignal: true, erase: { value: 0 } }, // TODO: confirm this is personal data; age is NOT NULL');
    expect(text).toContain('aadhaar_number: { category: "identity", purposes: ["account"] },');
    // A table with personal data but no subject column is left commented out, with a TODO.
    expect(text).toContain("// TODO: leads holds personal data, but has no column saying whose rows they are");
    expect(text).toContain('    // leads: {\n    //   table: "leads",\n    //   subject: "TODO",');
    expect(text).toContain('notPersonal: ["leads.email", "leads.name", "products.name"],');
    expect(text).not.toContain("// products: {");
  });
});

describe("dpdp-kit init: join tables and accounts linked to users", () => {
  const col = (name: string) => ({ name, notNull: false, type: "string" as const });
  const table = (name: string, ...columns: string[]) => ({ name, columns: columns.map(col) });
  const schema: Schema = {
    tables: [
      table("users", "id", "email", "owner_user_id"),
      table("students", "id", "email"),
      table("project_members", "id", "user_id", "phone"),
      table("org_users", "id", "user_id", "work_email"),
      table("customers", "id", "user_id", "phone"),
      table("course_students", "id", "student_id", "phone"),
      table("auth_users", "id", "email"),
      { ...table("addresses", "id", "account", "street"), references: [{ columns: ["account"], table: "users" }] },
    ],
  };
  const subjects = () => Object.fromEntries(planInit(schema).tables.map((t) => [t.table.name, t.subject?.name]));

  it("uses the link to the person, not the row's own id", () => {
    expect(subjects()).toEqual({
      users: "id",
      students: "id",
      project_members: "user_id",
      org_users: "user_id",
      customers: "user_id",
      course_students: "student_id",
      auth_users: "id",
      addresses: "account",
    });
  });

  it("keeps a people table's own id when nothing links it to another people table", () => {
    const alone: Schema = { tables: [table("customers", "id", "user_id", "phone")] };
    expect(planInit(alone).tables[0]!.subject?.name).toBe("id");
  });
});

describe("dpdp-kit init: tables linked to a person with no personal-looking column", () => {
  const sql = `
create table public.wallet_accounts (
  id uuid primary key,
  owner_id uuid not null references auth.users (id) on delete cascade,
  account_name text not null,
  balance bigint not null
);
create table public.wallet_profile (
  owner_id uuid primary key references auth.users (id) on delete cascade,
  theme text not null
);
create table public.wallet_history (
  id uuid primary key,
  owner_id uuid not null references auth.users (id) on delete cascade,
  account_id uuid not null references public.wallet_accounts (id),
  balance bigint not null
);
create table public.games (
  id uuid primary key,
  white_user_id uuid references auth.users (id),
  black_user_id uuid references auth.users (id),
  result text
);
create table public.likes (user_id uuid not null, primary key (user_id));
create table public.exchange_rates (id uuid primary key, unit text not null, rate numeric not null);
create table public.dpdp_requests (id uuid primary key, user_id uuid not null, status text);
`;
  const project = () => {
    const dir = tmp();
    writeFileSync(join(dir, "schema.sql"), sql);
    return { dir, file: join(dir, "schema.sql") };
  };

  it("lists them in a TODO, with the columns that say whose they are and what else they hold", async () => {
    const { code, out, text } = await generateAndAudit(project().file);
    expect(text).toContain("// TODO: these tables' rows belong to a person too");
    expect(text).toContain("    // - wallet_profile, by owner_id: theme\n");
    expect(text).toContain("    // - wallet_history, by owner_id: account_id, balance\n");
    expect(text).toContain("    // - games, by white_user_id or black_user_id: result\n");
    expect(text).toContain("    // - likes, by user_id\n");
    // Mapped already, about no one, or dpdp-kit's own.
    expect(text).not.toMatch(/\/\/ - (wallet_accounts|exchange_rates|dpdp_requests)/);
    expect(text).not.toContain("exchange_rates");
    // They're comments, so the draft still passes the audit.
    expect(out).toMatch(/0 error\(s\)/);
    expect(code).toBe(0);
  });

  it("names them when the command finishes, and says nothing when there are none", async () => {
    const { dir } = project();
    const { code, out } = await run(runInit, ["--schema", "schema.sql"], dir);
    expect(code).toBe(0);
    expect(out).toContain("Not mapped, though their rows belong to a person: wallet_profile, wallet_history, games, likes. See the TODO under data.");

    const all: Schema = { tables: [{ name: "users", columns: [{ name: "id" }, { name: "email" }] }] };
    expect(planInit(all).unmapped).toEqual([]);
    expect(initConfig(all, { name: "Acme" })).not.toContain("rows belong to a person too");
  });
});

describe("dpdp-kit init: rows several people share", () => {
  const users = "CREATE TABLE users (id text PRIMARY KEY, email text);";
  const games = (action: string) => `${users}
    CREATE TABLE games (id text PRIMARY KEY, white_user_id text REFERENCES users (id) ${action}, white_name text NOT NULL,
      black_user_id text REFERENCES users (id) ${action}, black_name text NOT NULL);`;
  const draft = async (sql: string) => {
    const schema = sqlSchema(sql);
    const text = initConfig(schema, { name: "Acme" });
    const config = await loadConfig(save(text));
    const issues = [...audit(config), ...checkSchema(config, schema)];
    const entries = Object.entries(config.data).map(([key, d]) => [key, d.subject, Object.keys(d.fields).join(), d.legalHold?.keep]);
    return { text, config, issues, entries, errors: issues.filter((i) => i.level === "error") };
  };

  it("maps a game once per player, and deleting one player keeps the other's game", async () => {
    const { config, entries, errors, text } = await draft(games("ON DELETE SET NULL"));
    expect(errors).toEqual([]);
    expect(entries).toEqual([
      ["users", "id", "email", undefined],
      ["games_white", "white_user_id", "white_name", "0d"],
      ["games_black", "black_user_id", "black_name", "0d"],
    ]);
    expect(text.match(/mapped once for each/g)).toHaveLength(1);

    const pg = new PGlite();
    const query = async (sql: string, params: readonly unknown[]) => (await pg.query<Record<string, unknown>>(sql, [...params])).rows;
    await pg.exec(`${DPDP_DDL} ${games("ON DELETE SET NULL")}
      INSERT INTO users VALUES ('a', 'a@example.in'), ('b', 'b@example.in');
      INSERT INTO games VALUES ('g1', 'a', 'Asha', 'b', 'Bala'), ('g2', 'b', 'Bala', 'a', 'Asha');`);
    let now = Date.parse("2026-12-26T10:00:00.000Z");
    const dpdp = createDpdp({ config, store: postgresStore(query), data: postgresData(query), now: () => new Date(now) });
    await dpdp.erasure.deleteAccount("a");
    now += 366 * 24 * 60 * 60 * 1000;
    expect((await dpdp.retention.run()).failed).toEqual([]);
    expect((await pg.query("SELECT white_name, black_name FROM games ORDER BY id")).rows).toEqual([
      { white_name: "[erased]", black_name: "Bala" },
      { white_name: "Bala", black_name: "[erased]" },
    ]);
    expect((await pg.query("SELECT id FROM users")).rows).toEqual([{ id: "b" }]);
    await pg.close();
  });

  it("maps the student's session by user_id, and the reviewer's name by reviewed_by", async () => {
    const { entries, errors, text } = await draft(`${users}
      CREATE TABLE sessions (id text PRIMARY KEY, user_id text REFERENCES users (id) ON DELETE CASCADE, phone text,
        reviewed_by text REFERENCES users (id) ON DELETE SET NULL, reviewed_by_name text, moderator_id text REFERENCES users (id) ON DELETE SET NULL);`);
    // Deleting the student deletes the session, as its own entry says, so that's no broken hold.
    expect(errors).toEqual([]);
    expect(entries.slice(1)).toEqual([
      ["sessions", "user_id", "phone", undefined],
      ["sessions_reviewed_by", "reviewed_by", "reviewed_by_name", "0d"],
    ]);
    expect(text.replace(/\n\s*\/\/ /g, " ")).toContain("only through moderator_id aren't in that person's access or erasure requests");
  });

  it("asks about a column that could be either person's", async () => {
    const { entries, errors, text } = await draft(`${users}
      CREATE TABLE deals (id text PRIMARY KEY, buyer_id text REFERENCES users (id) ON DELETE SET NULL, buyer_name text,
        seller_id text REFERENCES users (id) ON DELETE SET NULL, seller_name text, phone text);`);
    expect(errors).toEqual([]);
    expect(entries.slice(1)).toEqual([
      ["deals_buyer", "buyer_id", "buyer_name,phone", "0d"],
      ["deals_seller", "seller_id", "seller_name", "0d"],
    ]);
    expect(text).toContain("// TODO: check this is about the person in buyer_id");
  });

  it("keeps one entry when the database deletes the row with either person, or the names don't say", async () => {
    const cascade = await draft(games("ON DELETE CASCADE"));
    expect(cascade.errors).toEqual([]);
    expect(cascade.entries.slice(1)).toEqual([["games", "white_user_id", "white_name,black_name", undefined]]);
    expect(cascade.text).toContain("games has 2 columns pointing at a person");
    const unclear = await draft(`${users} CREATE TABLE chats (id text PRIMARY KEY, sender_id text REFERENCES users (id) ON DELETE SET NULL, receiver_id text REFERENCES users (id) ON DELETE SET NULL, phone text);`);
    expect(unclear.errors).toEqual([]);
    expect(unclear.entries.slice(1)).toEqual([["chats", "sender_id", "phone", undefined]]);
  });

  it("lists tables that belong to a person only through another", async () => {
    const { errors, text } = await draft(`${users}
      CREATE TABLE orders (id text PRIMARY KEY, user_id text REFERENCES users (id) ON DELETE CASCADE, address text);
      CREATE TABLE order_items (id text PRIMARY KEY, order_id text REFERENCES orders (id) ON DELETE CASCADE, quantity int);
      CREATE TABLE products (id text PRIMARY KEY, title text, created_by text REFERENCES users (id) ON DELETE SET NULL);
      CREATE TABLE prices (id text PRIMARY KEY, product_id text REFERENCES products (id), amount int);`);
    expect(errors).toEqual([]);
    expect(text).toContain("// - order_items, through orders");
    expect(text).not.toContain("prices, through"); // created_by says who added a product, not whose it is
  });

  it("splits by column names alone when there are no foreign keys", async () => {
    const { entries, errors } = await draft("CREATE TABLE games (id text PRIMARY KEY, white_user_id text, white_name text, black_user_id text, black_name text);");
    expect(errors).toEqual([]);
    expect(entries).toEqual([
      ["games_white", "white_user_id", "white_name", "0d"],
      ["games_black", "black_user_id", "black_name", "0d"],
    ]);
  });
});

describe("dpdp-kit init: nested Mongoose paths", () => {
  it("lists each nested path of a collection with no subject in notPersonal, and the audit accepts them", async () => {
    const { Mongoose } = await import("mongoose");
    const { mongooseSchema } = await import("../src/mongodb.js");
    const m = new Mongoose();
    m.model("Lead", new m.Schema({ email: String, profile: { phone: String, city: String } }), "leads");
    const schema = mongooseSchema(m);
    const text = initConfig(schema, { name: "Acme" });
    expect(text).toContain('notPersonal: ["leads.email", "leads.profile.phone", "leads.profile.city"],');
    const config = await loadConfig(save(text));
    expect([...audit(config), ...checkSchema(config, schema)].filter((i) => i.level === "error" || i.code === "stale-not-personal")).toEqual([]);
  });
});

describe("dpdp-kit init: the command", () => {
  const prismaApp = () => {
    const dir = tmp();
    mkdirSync(join(dir, "prisma"));
    writeFileSync(join(dir, "prisma", "schema.prisma"), readFileSync(join(fixtures, "schema.prisma"), "utf8"));
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "acme-shop" }));
    return dir;
  };

  it("writes dpdp.config.ts from the schema it finds, named after the package", async () => {
    const dir = prismaApp();
    const { code, out } = await run(runInit, [], dir);
    expect(code).toBe(0);
    expect(out).toContain("Wrote dpdp.config.ts from prisma/schema.prisma");
    expect(out).toContain("npx dpdp-kit audit --schema prisma/schema.prisma");
    const text = readFileSync(join(dir, "dpdp.config.ts"), "utf8");
    expect(text).toContain('name: "acme-shop"');
    expect(text).toContain('import { defineConfig } from "dpdp-kit";');
  });

  it("won't overwrite a config without --force", async () => {
    const dir = prismaApp();
    writeFileSync(join(dir, "dpdp.config.ts"), "// mine\n");
    const refused = await run(runInit, [], dir);
    expect(refused.code).toBe(1);
    expect(refused.out).toContain("dpdp.config.ts already exists. Pass --force");
    expect(readFileSync(join(dir, "dpdp.config.ts"), "utf8")).toBe("// mine\n");

    const forced = await run(runInit, ["--force"], dir);
    expect(forced.code).toBe(0);
    expect(readFileSync(join(dir, "dpdp.config.ts"), "utf8")).toContain("defineConfig");

    // Nor next to a config under another name, which the audit would pick up instead.
    const other = prismaApp();
    writeFileSync(join(other, "dpdp.config.mjs"), "export default {};\n");
    expect((await run(runInit, [], other)).out).toContain("dpdp.config.mjs already exists");
  });

  it("won't write a second default config with --out next to an existing one", async () => {
    const dir = prismaApp();
    writeFileSync(join(dir, "dpdp.config.ts"), "// mine\n");
    const refused = await run(runInit, ["--out", "dpdp.config.mjs"], dir);
    expect(refused.code).toBe(1);
    expect(refused.out).toContain("dpdp.config.ts already exists");
    expect(existsSync(join(dir, "dpdp.config.mjs"))).toBe(false);
  });

  it("--stdout prints the config and writes nothing, even next to an existing one", async () => {
    const dir = prismaApp();
    writeFileSync(join(dir, "dpdp.config.ts"), "// mine\n");
    const { code, out } = await run(runInit, ["--stdout"], dir);
    expect(code).toBe(0);
    expect(out).toMatch(/^import \{ defineConfig \} from "dpdp-kit";/);
    expect(out).not.toContain("Wrote");
    expect(readFileSync(join(dir, "dpdp.config.ts"), "utf8")).toBe("// mine\n");
  });

  it("--out writes elsewhere, and says to pass --config to the audit", async () => {
    const dir = prismaApp();
    mkdirSync(join(dir, "config"));
    const { code, out } = await run(runInit, ["--out", "config/dpdp.config.ts"], dir);
    expect(code).toBe(0);
    expect(existsSync(join(dir, "config", "dpdp.config.ts"))).toBe(true);
    expect(out).toContain("npx dpdp-kit audit --config config/dpdp.config.ts --schema prisma/schema.prisma");
  });

  it("finds a Drizzle schema through drizzle.config.ts, then src/models.ts", async () => {
    const drizzle = tmp();
    writeFileSync(join(drizzle, "drizzle.config.ts"), `export default { dialect: "postgresql", schema: ${JSON.stringify(join(fixtures, "schema.ts"))} };\n`);
    const fromConfig = await run(runInit, ["--stdout"], drizzle);
    expect(fromConfig.code).toBe(0);
    expect(fromConfig.out).toContain(`started this from ${join(fixtures, "schema.ts")}`);
    expect(fromConfig.out).toContain('subject: "user_id"');

    const mongoose = tmp();
    mkdirSync(join(mongoose, "src"));
    writeFileSync(join(mongoose, "src", "models.ts"), `export * from ${JSON.stringify(join(fixtures, "models.ts"))};\n`);
    const fromModels = await run(runInit, ["--stdout"], mongoose);
    expect(fromModels.code).toBe(0);
    expect(fromModels.out).toContain("started this from src/models.ts");
  });

  it("reads drizzle.config's top-level schema, a folder of schema files, and not migrations.schema", async () => {
    const dir = tmp();
    mkdirSync(join(dir, "drizzle"));
    mkdirSync(join(dir, "src", "db", "schema"), { recursive: true });
    writeFileSync(join(dir, "src", "db", "schema", "users.ts"), `export * from ${JSON.stringify(join(fixtures, "schema.ts"))};\n`);
    writeFileSync(join(dir, "src", "db", "schema", "enums.ts"), `export const roles = ["admin", "member"] as const;\n`);
    writeFileSync(
      join(dir, "drizzle.config.ts"),
      `export default { dialect: "postgresql", out: "./drizzle", migrations: { schema: "drizzle", table: "migrations" }, schema: "./src/db/schema" };\n`,
    );
    const { code, out } = await run(runInit, ["--stdout"], dir);
    expect(code).toBe(0);
    expect(out).toContain("started this from src/db/schema");
    expect(out).toContain('subject: "user_id"');
  });

  it("asks for --schema when drizzle.config lists several schema files", async () => {
    const dir = tmp();
    writeFileSync(join(dir, "drizzle.config.ts"), `export default { schema: ["./a.ts", "./b.ts"] };\n`);
    writeFileSync(join(dir, "a.ts"), "export {};\n");
    writeFileSync(join(dir, "b.ts"), "export {};\n");
    const { code, out } = await run(runInit, [], dir);
    expect(code).toBe(1);
    expect(out).toContain("No schema found");
  });

  it("--help and -h print the usage and write nothing", async () => {
    for (const flag of ["--help", "-h"]) {
      const dir = prismaApp();
      const { code, out } = await run(runInit, [flag], dir);
      expect(code).toBe(0);
      expect(out).toContain("Usage: dpdp-kit init");
      for (const option of ["--schema", "--out", "--stdout", "--force"]) expect(out).toContain(option);
      expect(out).toContain("prisma/schema.prisma, prisma/schema/, the schema in drizzle.config.*");
      expect(existsSync(join(dir, "dpdp.config.ts"))).toBe(false);
    }
  });

  it("refuses an unknown option, a stray argument, or an option missing its value, and writes nothing", async () => {
    for (const [argv, message] of [
      [["--stdotu"], "Unknown option --stdotu for dpdp-kit init."],
      [["--force", "--froce"], "Unknown option --froce for dpdp-kit init."],
      [["prisma/schema.prisma"], 'Unexpected argument "prisma/schema.prisma" for dpdp-kit init.'],
      [["--out"], "--out needs a value."],
      [["--out", "--stdout"], "--out needs a value."],
      [["--schema="], "--schema needs a value."],
      [["--force=yes"], "--force doesn't take a value."],
    ] as const) {
      const dir = prismaApp();
      const { code, out } = await run(runInit, [...argv], dir);
      expect(code, argv.join(" ")).toBe(1);
      expect(out).toBe(`${message}\nRun "dpdp-kit init --help" to see its options.`);
      expect(existsSync(join(dir, "dpdp.config.ts"))).toBe(false);
    }
  });

  it("takes --option=value too", async () => {
    const dir = prismaApp();
    const { code } = await run(runInit, ["--schema=prisma/schema.prisma", "--out=custom.config.ts"], dir);
    expect(code).toBe(0);
    expect(existsSync(join(dir, "custom.config.ts"))).toBe(true);
  });

  it("says where it looked when there's no schema, or the one given is missing", async () => {
    const empty = await run(runInit, [], tmp());
    expect(empty.code).toBe(1);
    expect(empty.out).toContain("No schema found");
    expect(empty.out).toContain("--schema");
    const missing = await run(runInit, ["--schema", "nope.prisma"], tmp());
    expect(missing.code).toBe(1);
    expect(missing.out).toContain("Schema file not found: nope.prisma");
  });
});
