// `dpdp-kit check-deletion` says what the database does when an account is deleted. Each claim about
// foreign keys is checked against Postgres (PGlite), not only against the message.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { checkDeletion, formatDeletionReport, sqlSchema } from "../src/index.js";
import { prismaSchema } from "../src/prisma.js";
import { runDeletionCheck } from "../src/run-deletion.js";

const check = (sql: string) => checkDeletion(sqlSchema(sql));
const found = (sql: string) => check(sql).findings.map((f) => `${f.level}:${f.code}:${f.path}`);
const USERS = "CREATE TABLE users (id text PRIMARY KEY, email text);";

/** Run the SQL and some rows on Postgres, delete user `a`, and return the error or a query's rows. */
let pg: PGlite;
beforeAll(async () => {
  pg = new PGlite();
});
afterAll(async () => {
  await pg.close();
});
async function deleting(ddl: string, rows: string, after = "SELECT 1") {
  await pg.exec("DROP SCHEMA public CASCADE; CREATE SCHEMA public;");
  await pg.exec(ddl);
  await pg.exec(rows);
  try {
    await pg.exec("DELETE FROM users WHERE id = 'a'");
  } catch (err) {
    return (err as Error).message;
  }
  return (await pg.query(after)).rows;
}

describe("checkDeletion: the deletion fails", () => {
  it("on RESTRICT, and on a foreign key with no ON DELETE", async () => {
    for (const action of ["ON DELETE RESTRICT", "ON DELETE NO ACTION", ""]) {
      const sql = `${USERS} CREATE TABLE reviews (id text PRIMARY KEY, faculty_id text NOT NULL REFERENCES users (id) ${action}, note text);`;
      expect(found(sql)).toEqual(["error:deletion-blocked:reviews.faculty_id"]);
      expect(await deleting(sql, "INSERT INTO users VALUES ('a'); INSERT INTO reviews VALUES ('r', 'a')")).toMatch(/violates .*foreign key/);
    }
  });

  it("on SET NULL when the column is NOT NULL", async () => {
    const sql = `${USERS} CREATE TABLE posts (id text PRIMARY KEY, user_id text NOT NULL REFERENCES users (id) ON DELETE SET NULL, phone text);`;
    expect(found(sql)).toEqual(["error:deletion-blocked:posts.user_id"]);
    expect(check(sql).kept).toEqual([]);
    expect(await deleting(sql, "INSERT INTO users VALUES ('a'); INSERT INTO posts VALUES ('p', 'a')")).toMatch(/null value in column "user_id"/);
  });

  it("when rows that go with the account are pointed at by rows that don't", async () => {
    const sql = `${USERS}
      CREATE TABLE orders (id text PRIMARY KEY, user_id text REFERENCES users (id) ON DELETE CASCADE);
      CREATE TABLE order_items (id text PRIMARY KEY, order_id text REFERENCES orders (id));`;
    expect(found(sql)).toEqual(["error:deletion-blocked:order_items.order_id"]);
    expect(await deleting(sql, "INSERT INTO users VALUES ('a'); INSERT INTO orders VALUES ('o', 'a'); INSERT INTO order_items VALUES ('i', 'o')")).toMatch(/violates foreign key/);
  });

  it("only warns when those rows go too, unless they're another person's", async () => {
    for (const action of ["", "ON DELETE RESTRICT"]) {
      const sql = `${USERS}
        CREATE TABLE posts (id text PRIMARY KEY, user_id text REFERENCES users (id) ON DELETE CASCADE);
        CREATE TABLE comments (id text PRIMARY KEY, user_id text REFERENCES users (id) ON DELETE CASCADE, post_id text REFERENCES posts (id) ${action});`;
      expect(found(sql)).toEqual(["warning:deletion-blocked:comments.post_id"]);
      const rows = "INSERT INTO users VALUES ('a'), ('b'); INSERT INTO posts VALUES ('p', 'a');";
      expect(await deleting(sql, `${rows} INSERT INTO comments VALUES ('c', 'a', 'p')`)).toEqual([{ "?column?": 1 }]);
      expect(await deleting(sql, `${rows} INSERT INTO comments VALUES ('c', 'b', 'p')`)).toMatch(/violates .*foreign key/);
    }
  });

  it("when a person points at another", async () => {
    const sql = "CREATE TABLE users (id text PRIMARY KEY, invited_by text REFERENCES users (id));";
    expect(found(sql)).toEqual(["error:deletion-blocked:users.invited_by"]);
    expect(await deleting(sql, "INSERT INTO users VALUES ('a', NULL), ('b', 'a')")).toMatch(/violates foreign key/);
  });

  it("knows a Supabase profile blocks deleting the auth user, and one with CASCADE goes with it", () => {
    const profiles = (action: string) => `CREATE TABLE public.profiles (id uuid PRIMARY KEY REFERENCES auth.users (id) ${action}, full_name text);`;
    expect(found(profiles(""))).toEqual(["error:deletion-blocked:profiles.id"]);
    expect(check(profiles("ON DELETE CASCADE"))).toEqual({ people: ["auth.users"], deleted: ["profiles"], kept: [], findings: [] });
  });
});

describe("checkDeletion: personal data stays", () => {
  const GAMES = `${USERS}
    CREATE TABLE games (id text PRIMARY KEY, white_user_id text REFERENCES users (id) ON DELETE SET NULL, white_name text,
      black_user_id text REFERENCES users (id) ON DELETE SET NULL, black_name text, result text);`;

  it("names each person's own columns in a row two people share", async () => {
    const report = check(GAMES);
    expect(report.findings.map((f) => `${f.path} ${f.message}`)).toEqual([
      "games.white_user_id is set to NULL and white_name stays",
      "games.black_user_id is set to NULL and black_name stays",
    ]);
    expect(report.kept).toEqual(["games"]);
    expect(await deleting(GAMES, "INSERT INTO users VALUES ('a'), ('b'); INSERT INTO games VALUES ('g', 'a', 'Asha', 'b', 'Bala', '1-0')", "SELECT white_user_id, white_name FROM games")).toEqual([
      { white_user_id: null, white_name: "Asha" },
    ]);
  });

  it("tells who a column is about: reviewed_by_name isn't the student's", () => {
    const sql = `${USERS} CREATE TABLE sessions (id text PRIMARY KEY, user_id text REFERENCES users (id) ON DELETE CASCADE, phone text,
      reviewed_by text REFERENCES users (id) ON DELETE SET NULL, reviewed_by_name text);`;
    const report = check(sql);
    expect(report.findings.map((f) => f.message)).toEqual(["is set to NULL and reviewed_by_name stays"]);
    expect(report).toMatchObject({ deleted: ["sessions"], kept: [] });
  });

  it("asks when the names don't say, and leaves a product's name alone", () => {
    expect(found(`${USERS} CREATE TABLE deals (id text PRIMARY KEY, buyer_id text REFERENCES users (id) ON DELETE SET NULL, seller_id text REFERENCES users (id) ON DELETE SET NULL, phone text);`)).toEqual([
      "warning:data-left-behind:deals.buyer_id",
      "warning:data-left-behind:deals.seller_id",
    ]);
    expect(found(`${USERS} CREATE TABLE products (id text PRIMARY KEY, name text, created_by text REFERENCES users (id) ON DELETE SET NULL);`)).toEqual([]);
  });
});

describe("checkDeletion: other people's rows, and rows nothing links", () => {
  it("warns when a cascade deletes a row two people share, but not a join row", async () => {
    const sql = `${USERS} CREATE TABLE messages (id text PRIMARY KEY, sender_id text REFERENCES users (id) ON DELETE CASCADE, receiver_id text REFERENCES users (id) ON DELETE CASCADE, body text);`;
    expect(found(sql)).toEqual(["warning:others-rows-deleted:messages.sender_id, receiver_id"]);
    expect(await deleting(sql, "INSERT INTO users VALUES ('a'), ('b'); INSERT INTO messages VALUES ('m', 'a', 'b', 'Hi')", "SELECT * FROM messages")).toEqual([]);
    expect(
      found(`${USERS} CREATE TABLE follows (follower_id text REFERENCES users (id) ON DELETE CASCADE, followed_id text REFERENCES users (id) ON DELETE CASCADE, created_at timestamptz, PRIMARY KEY (follower_id, followed_id));`),
    ).toEqual([]);
  });

  it("warns when other people's comments go with a post, unless the key proves they're the same person's", () => {
    const comments = (fk: string) => `${USERS}
      CREATE TABLE posts (id text, user_id text REFERENCES users (id) ON DELETE CASCADE, PRIMARY KEY (id), UNIQUE (id, user_id));
      CREATE TABLE comments (id text PRIMARY KEY, user_id text REFERENCES users (id) ON DELETE CASCADE, post_id text, body text, FOREIGN KEY ${fk} ON DELETE CASCADE);`;
    expect(found(comments("(post_id) REFERENCES posts (id)"))).toEqual(["warning:others-rows-deleted:comments.post_id"]);
    expect(found(comments("(post_id, user_id) REFERENCES posts (id, user_id)"))).toEqual([]);
  });

  it("lists rows with no foreign key, and personal data with no person", () => {
    const sql = `${USERS}
      CREATE TABLE orders (id text PRIMARY KEY, user_id text NOT NULL, address text);
      CREATE TABLE leads (id text PRIMARY KEY, email text);
      CREATE TABLE products (id text PRIMARY KEY, name text);
      CREATE TABLE dpdp_requests (id text PRIMARY KEY, user_id text, email text);`;
    expect(check(sql).findings.map((f) => `${f.level}:${f.code}:${f.path} ${f.message}`)).toEqual([
      "warning:rows-not-linked:orders.user_id has no foreign key, and the rows hold address",
      "warning:no-link-to-person:leads holds email",
    ]);
  });

  it("leaves views out: they hold no rows of their own", () => {
    const schema = prismaSchema(`
      model User {
        id String @id
      }
      view UserStats {
        userId String @unique
        phone  String
      }
      view Customers {
        email String @unique
      }`);
    expect(checkDeletion(schema)).toEqual({ people: ["User"], deleted: [], kept: [], findings: [] });
  });

  it("reads Prisma's defaults: Restrict for a required relation, SetNull for an optional one", () => {
    const schema = prismaSchema(`
      model User {
        id    String @id
        posts Post[]
        notes Note[]
      }
      model Post {
        id     String @id
        userId String
        user   User   @relation(fields: [userId], references: [id])
      }
      model Note {
        id     String  @id
        userId String?
        phone  String?
        user   User?   @relation(fields: [userId], references: [id])
      }`);
    expect(checkDeletion(schema).findings.map((f) => `${f.code}:${f.path}`)).toEqual(["deletion-blocked:Post.userId", "data-left-behind:Note.userId"]);
  });
});

describe("checkDeletion: Supabase Storage", () => {
  const PROFILES = "CREATE TABLE public.profiles (id uuid PRIMARY KEY REFERENCES auth.users (id) ON DELETE CASCADE);";
  const fn = (body: string, name = "public.delete_account") => `CREATE OR REPLACE FUNCTION ${name}() RETURNS void LANGUAGE plpgsql SECURITY DEFINER AS $$ BEGIN ${body} END; $$;`;
  const BUCKET = "INSERT INTO storage.buckets (id, name) VALUES ('avatars', 'avatars');";

  it("says files stay when the SQL sets up Storage, and nothing when it doesn't", () => {
    expect(found(`${PROFILES} ${BUCKET}`)).toEqual(["warning:files-left-behind:storage.objects"]);
    expect(found(`${PROFILES} CREATE POLICY "own files" ON storage.objects FOR DELETE USING (auth.uid()::text = owner_id);`)).toEqual(["warning:files-left-behind:storage.objects"]);
    expect(found(`${PROFILES} -- storage.objects is not used`)).toEqual([]);
    expect(found("CREATE TABLE public.profiles (id uuid PRIMARY KEY REFERENCES auth.users (id) ON DELETE CASCADE, storage text, objects text);")).toEqual([]);
  });

  it("finds a deletion function that Supabase will refuse, and one that isn't about accounts", () => {
    const report = check(`${PROFILES} ${fn("-- files first\nDELETE FROM storage.objects WHERE owner = auth.uid(); DELETE FROM auth.users WHERE id = auth.uid();")}`);
    expect(report.findings.map((f) => `${f.level}:${f.path} ${f.message}`)[0]).toBe(
      "error:delete_account() deletes from storage.objects, which Supabase refuses, so the whole function fails and the account isn't deleted",
    );
    expect(found(`${PROFILES} ${fn("delete from only storage.objects where name like 'tmp/%';", "clean_tmp")}`)[0]).toBe("warning:storage-sql-delete:clean_tmp()");
  });

  it("goes by the function's last definition, and not by comments", () => {
    const bad = fn("DELETE FROM storage.objects; DELETE FROM auth.users;");
    const files = ["warning:files-left-behind:storage.objects"];
    expect(found(`${PROFILES} ${BUCKET} ${bad} ${fn("DELETE FROM auth.users;")}`)).toEqual(files);
    expect(found(`${PROFILES} ${BUCKET} ${bad} DROP FUNCTION IF EXISTS public.delete_account();`)).toEqual(files);
    expect(found(`${PROFILES} ${BUCKET} ${fn("/* DELETE FROM storage.objects */ DELETE FROM auth.users;")}`)).toEqual(files);
  });
});

describe("checkDeletion: login codes", () => {
  it("knows better-auth's and Auth.js's tables, and leaves other identifiers alone", () => {
    const table = (name: string, columns: string) => `${USERS} CREATE TABLE ${name} (${columns});`;
    for (const sql of [
      table("verification", "id text PRIMARY KEY, identifier text NOT NULL, value text NOT NULL, expires_at timestamptz"),
      table('"VerificationToken"', "identifier text, token text, expires timestamptz"),
      table("verification_token", "identifier text, token text, expires timestamptz"),
    ]) expect(found(sql).map((f) => f.split(":").slice(0, 2).join(":"))).toEqual(["warning:no-link-to-person"]);
    expect(found(table("devices", "id text PRIMARY KEY, identifier text, expires_at timestamptz"))).toEqual([]);
    expect(found(table("verifications", "id text PRIMARY KEY, identifier text"))).toEqual([]); // no expiry: not a login code
  });
});

describe("dpdp-kit check-deletion: the command", () => {
  const run = async (argv: string[], cwd: string) => {
    const lines: string[] = [];
    const code = await runDeletionCheck(argv, cwd, (l) => lines.push(l));
    return { code, out: lines.join("\n") };
  };
  const project = (sql: string) => {
    const dir = mkdtempSync(join(tmpdir(), "dpdp-kit-deletion-"));
    mkdirSync(join(dir, "supabase", "migrations"), { recursive: true });
    writeFileSync(join(dir, "supabase", "migrations", "1.sql"), sql);
    return dir;
  };
  const blocked = `${USERS} CREATE TABLE posts (id text PRIMARY KEY, user_id text REFERENCES users (id));`;

  it("finds the schema with no config, reports, and fails only with --strict", async () => {
    const dir = project(blocked);
    const { code, out } = await run([], dir);
    expect(code).toBe(0);
    expect(out).toContain("Read 2 table(s) from supabase/migrations.");
    expect(out).toContain("✖ The deletion can fail\n    - posts.user_id references users (ON DELETE NO ACTION)");
    expect(out).toContain("1 problem(s), 0 to check");
    expect((await run(["--strict"], dir)).code).toBe(1);
  });

  it("says so when there's nothing wrong, or nobody in the schema", async () => {
    const fine = await run(["--strict"], project(`${USERS} CREATE TABLE posts (id text PRIMARY KEY, user_id text REFERENCES users (id) ON DELETE CASCADE);`));
    expect(fine.code).toBe(0);
    expect(fine.out).toContain("Deleted with the account: posts");
    expect(fine.out).toContain("✔ No problems found in the schema.");
    expect(formatDeletionReport(check("CREATE TABLE products (id text PRIMARY KEY, name text);"))).toContain("nothing to check");
  });

  it("explains itself, a missing schema and a bad option", async () => {
    const empty = mkdtempSync(join(tmpdir(), "dpdp-kit-deletion-"));
    expect(await run(["--help"], empty)).toMatchObject({ code: 0, out: expect.stringContaining("Usage: dpdp-kit check-deletion") });
    expect(await run([], empty)).toMatchObject({ code: 1, out: expect.stringContaining("No schema found") });
    expect(await run(["--schema", "nope.sql"], empty)).toMatchObject({ code: 1, out: "Schema file not found: nope.sql" });
    expect(await run(["--stirct"], empty)).toMatchObject({ code: 1, out: expect.stringContaining("Unknown option --stirct for dpdp-kit check-deletion.") });
  });

  it("prints GitHub annotations: errors only when --strict makes them fail the check", async () => {
    const dir = project(blocked);
    const report = await run(["--format", "github"], dir);
    expect(report.code).toBe(0);
    expect(report.out).toMatch(/^::warning file=.*supabase\/migrations,title=dpdp-kit%3A posts.user_id::posts.user_id references users/m);
    expect(report.out).not.toContain("::error");
    const strict = await run(["--format", "github", "--strict"], dir);
    expect(strict.code).toBe(1);
    expect(strict.out).toMatch(/^::error file=/m);
    expect(await run(["--format", "xml"], dir)).toMatchObject({ code: 1, out: expect.stringContaining("Unknown --format") });
  });

  it("reads a Drizzle schema too", async () => {
    const { code, out } = await run(["--schema", "schema.ts"], resolve(import.meta.dirname, "fixtures"));
    expect(code).toBe(0);
    expect(out).toContain("table(s) from schema.ts");
  });
});
