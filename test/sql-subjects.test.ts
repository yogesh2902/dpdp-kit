import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { boolean, pgTable, text, uuid } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";
import { initConfig, planInit } from "../src/init.js";
import { drizzleSchema } from "../src/drizzle.js";
import { checkSchema, type DpdpConfig, sqlSchema } from "../src/index.js";
import { prismaSchema } from "../src/prisma.js";
import { loadSchema } from "../src/run-audit.js";

/** Shaped like a Supabase app's tables: profiles extend auth.users, and the rest point at profiles. */
const app = `
  create table public.profiles (
    id uuid primary key references auth.users (id) on delete cascade,
    display_name text not null
  );
  create table public.private_profiles (
    id uuid primary key references public.profiles (id) on delete cascade,
    birth_date date
  );
  create table public.spots (
    id uuid primary key default gen_random_uuid(),
    created_by uuid default auth.uid() references public.profiles (id) on delete set null,
    city text,
    published boolean not null default false
  );
  create table public.spot_photos (
    id uuid primary key default gen_random_uuid(),
    spot_id uuid not null references public.spots (id) on delete cascade,
    taken_at timestamptz
  );
  create table public.spot_fixes (
    id uuid primary key default gen_random_uuid(),
    spot_id uuid not null references public.spots (id) on delete cascade,
    sent_by uuid not null references public.profiles (id) on delete cascade,
    phone text
  );
  create table public.invite_prizes (
    person uuid primary key references public.profiles (id) on delete cascade,
    paid_by uuid references public.profiles (id) on delete set null,
    upi text
  );
  create table public.reports (
    id uuid primary key default gen_random_uuid(),
    reporter_id uuid default auth.uid() references public.profiles (id) on delete set null,
    photo_id uuid references public.spot_photos (id) on delete cascade,
    user_id uuid references public.profiles (id) on delete cascade,
    contact_email text
  );
  create table public.waitlist (
    id bigint generated always as identity primary key,
    email text,
    whatsapp text,
    whatsapp_consent boolean not null default false,
    birth_date date
  );
`;

const plan = () => planInit(sqlSchema(app));
const subjects = () => Object.fromEntries(plan().tables.map((t) => [t.table.name, t.subject?.name]));
const fieldsOf = (name: string) => plan().tables.find((t) => t.table.name === name)?.fields.map((f) => f.column.name);

describe("init: whose rows they are, by foreign key", () => {
  it("follows links to people tables, through tables that extend them one to one", () => {
    expect(subjects()).toEqual({
      profiles: "id", // → auth.users
      private_profiles: "id", // → profiles → auth.users
      spots: "created_by",
      spot_fixes: "sent_by",
      invite_prizes: "person",
      reports: "user_id",
      waitlist: undefined, // nothing points at a person
    });
  });

  it("prefers a column named for a person, and says to check when there are others", () => {
    const prizes = plan().tables.find((t) => t.table.name === "invite_prizes")!;
    expect(prizes.subjectTodo).toContain("(person, paid_by)");
    const reports = plan().tables.find((t) => t.table.name === "reports")!;
    expect(reports.subjectTodo).toContain("(user_id, reporter_id)");
    expect(reports.subjectTodo).toContain("only through reporter_id aren't in their access or erasure requests");
    expect(plan().tables.find((t) => t.table.name === "spots")!.subjectTodo).toBeUndefined();
    const text = initConfig(sqlSchema(app), { name: "Test" });
    expect(text).toContain('      table: "reports",\n      // TODO: reports has 2 columns pointing at a person (user_id, reporter_id).');
    expect(text).toContain('      subject: "user_id",');
  });

  it("without a person-like name, takes the primary key, then the first column", () => {
    const schema = sqlSchema(`
      create table users (id bigint primary key);
      create table invites (friend bigint primary key references users, inviter bigint not null references users, note text, email text);
      create table blocks (blocker bigint references users, blocked bigint references users, phone text, primary key (blocker, blocked));
    `);
    const tables = planInit(schema).tables;
    expect(tables.find((t) => t.table.name === "invites")?.subject?.name).toBe("friend");
    expect(tables.find((t) => t.table.name === "blocks")?.subject?.name).toBe("blocker");
    expect(tables.find((t) => t.table.name === "blocks")?.subjectTodo).toContain("(blocker, blocked)");
  });

  it("doesn't take a link to a column other than the primary key as a person", () => {
    const schema = sqlSchema(`
      create table users (id bigint primary key, email text unique);
      create table mail_log (sent_to text references users (email), phone text);
    `);
    expect(planInit(schema).tables.find((t) => t.table.name === "mail_log")?.subject).toBeUndefined();
  });

  it("a table that only references another table's primary key from its own isn't a people table unless that one is", () => {
    const schema = sqlSchema(`
      create table products (id bigint primary key);
      create table product_details (id bigint primary key references products, name text);
    `);
    expect(planInit(schema).tables.find((t) => t.table.name === "product_details")?.subject).toBeUndefined();
  });
});

describe("links and booleans aren't personal by name alone", () => {
  it("init leaves out a link to another table and a boolean, but keeps real data", () => {
    expect(fieldsOf("reports")).toEqual(["contact_email"]); // not photo_id
    expect(fieldsOf("waitlist")).toEqual(["email", "whatsapp", "birth_date"]); // not whatsapp_consent
    expect(fieldsOf("private_profiles")).toEqual(["birth_date"]);
    expect(fieldsOf("spot_fixes")).toEqual(["phone"]);
  });

  it("the audit doesn't flag them either", () => {
    const config = {
      fiduciary: { name: "Test" },
      purposes: { account: { basis: "consent", retain: "while-active" } },
      data: {},
      notPersonal: ["profiles.*", "spots.*", "spot_fixes.*", "invite_prizes.*", "private_profiles.*"],
    } as unknown as DpdpConfig<string>;
    const flagged = checkSchema(config, sqlSchema(app)).map((i) => i.path).sort();
    expect(flagged).toEqual([
      "schema.reports.contact_email",
      "schema.waitlist.birth_date",
      "schema.waitlist.email",
      "schema.waitlist.whatsapp",
    ]);
  });

  it("still flags a boolean that isn't contact or identity data, and a link to a people table", () => {
    const schema = sqlSchema(`
      create table users (id bigint primary key, upi_linked boolean, aadhaar_verified boolean);
      create table orders (id bigint primary key, customer_phone text references users (id));
    `);
    const flagged = checkSchema({ fiduciary: { name: "T" }, purposes: {}, data: {} } as unknown as DpdpConfig<string>, schema).map((i) => i.path);
    expect(flagged).toContain("schema.users.upi_linked"); // financial
    expect(flagged).not.toContain("schema.users.aadhaar_verified"); // identity, and a boolean
    expect(flagged).toContain("schema.orders.customer_phone");
  });

  it("works for Drizzle and Prisma schemas too", () => {
    const config = { fiduciary: { name: "T" }, purposes: {}, data: {} } as unknown as DpdpConfig<string>;
    const photos = pgTable("photos", { id: uuid("id").primaryKey(), takenAt: text("taken_at") });
    const waitlist = pgTable("waitlist", {
      id: uuid("id").primaryKey(),
      phone: text("phone"),
      whatsappConsent: boolean("whatsapp_consent"),
      photoId: uuid("photo_id").references(() => photos.id),
    });
    expect(checkSchema(config, drizzleSchema({ photos, waitlist })).map((i) => i.path)).toEqual(["schema.waitlist.phone"]);
    const prisma = prismaSchema(`
      model Photo {
        id      String   @id
        reports Report[]
      }
      model Report {
        id              String  @id
        phone           String?
        whatsappConsent Boolean @map("whatsapp_consent")
        photoId         String  @map("photo_id")
        photo           Photo   @relation(fields: [photoId], references: [id])
      }
    `);
    expect(checkSchema(config, prisma).map((i) => i.path)).toEqual(["schema.Report.phone"]);
  });
});

describe("init: Supabase's auth.users", () => {
  it("adds a commented example for the sign-in emails and phone numbers in auth.users", () => {
    const text = initConfig(sqlSchema(app), { name: "Test" });
    expect(text).toContain("// TODO: Supabase keeps sign-in emails and phone numbers in auth.users.");
    expect(text).toContain('    // auth_users: {\n    //   table: "auth.users",\n    //   subject: "id",');
    expect(text).toContain('    //     email: { category: "contact", purposes: ["account"] },');
  });

  it("only when the schema links to auth.users", () => {
    expect(initConfig(sqlSchema("create table users (id bigint primary key, email text)"), { name: "T" })).not.toContain("auth.users");
  });
});

describe("psql includes: \\i and \\ir", () => {
  const folder = (files: Record<string, string>) => {
    const dir = mkdtempSync(join(tmpdir(), "dpdp-kit-psql-"));
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(join(dir, name, ".."), { recursive: true });
      writeFileSync(join(dir, name), text);
    }
    return dir;
  };

  it("reads included files in place, relative to the including file, and skips other meta-commands", async () => {
    const dir = folder({
      "supabase/setup.sql": "\\set ON_ERROR_STOP on\nset client_min_messages = warning;\n\\ir ../docs/schema.sql\n\\ir 'app.sql'\n\\echo Done; all set up.\n",
      "supabase/app.sql": "create table spots (id uuid primary key);\nalter table waitlist add column phone text;\n",
      "docs/schema.sql": "create table waitlist (id bigint primary key, email text)",
    });
    // app.sql comes before setup.sql by name, but it's read where setup.sql includes it, after waitlist exists.
    const schema = await loadSchema(join(dir, "supabase"));
    expect(schema.tables.map((t) => t.name)).toEqual(["waitlist", "spots"]);
    expect(schema.tables[0]!.columns.map((c) => c.name)).toEqual(["id", "email", "phone"]);
    const one = await loadSchema(join(dir, "supabase/setup.sql"));
    expect(one.tables.map((t) => t.name)).toEqual(["waitlist", "spots"]);
  });

  it("reads each file once, through cycles and files included twice", async () => {
    const dir = folder({
      "a.sql": "\\ir common.sql\n\\ir b.sql\ncreate table a (id int);",
      "b.sql": "\\ir a.sql\n\\ir common.sql\ncreate table b (id int);",
      "common.sql": "\\ir common.sql\ncreate table common (id int);\nalter table common rename to shared;",
      "loop1.sql": "\\ir loop2.sql\ncreate table loop1 (id int);",
      "loop2.sql": "\\ir loop1.sql\ncreate table loop2 (id int);",
    });
    // Read twice, common.sql would create `common` again after renaming it.
    const schema = await loadSchema(dir);
    expect(schema.tables.map((t) => t.name).sort()).toEqual(["a", "b", "loop1", "loop2", "shared"]);
  });

  it("follows \\i with an absolute path, and says when an included file is missing", async () => {
    const dir = folder({ "extra.sql": "create table extra (id int);" });
    const main = folder({ "main.sql": `\\i ${join(dir, "extra.sql")}\n\\ir missing.sql\ncreate table main (id int);` });
    const lines: string[] = [];
    const schema = await loadSchema(join(main, "main.sql"), (l) => lines.push(l));
    expect(schema.tables.map((t) => t.name)).toEqual(["extra", "main"]);
    expect(lines.join("\n")).toContain("missing.sql, which doesn't exist. Reading the rest without it.");
  });

  it("isn't fooled by backslashes in strings, $$ bodies and comments", async () => {
    const dir = folder({
      "s.sql": "create table notes (body text default '\\ir nope.sql');\ncreate function f() returns void as $$\n\\ir nope.sql\n$$ language sql;\n-- \\ir nope.sql\ncreate table t (id int);",
    });
    const lines: string[] = [];
    const schema = await loadSchema(join(dir, "s.sql"), (l) => lines.push(l));
    expect(schema.tables.map((t) => t.name)).toEqual(["notes", "t"]);
    expect(lines).toEqual([]);
  });

  it("sqlSchema() skips meta-commands, which end the statement before them", () => {
    const schema = sqlSchema("\\set ON_ERROR_STOP on\ncreate table a (id int)\n\\gset\ncreate table b (id int);");
    expect(schema.tables.map((t) => t.name)).toEqual(["a", "b"]);
  });
});
