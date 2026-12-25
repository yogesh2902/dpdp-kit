// Proof after deletion: erasure.verify() and retention.run({ verify: true }) find what's left of a
// person, also in rows that no longer say whose they are, without ever recording the data itself.
import { PGlite } from "@electric-sql/pglite";
import { integer, pgTable, text } from "drizzle-orm/pg-core";
import { describe, expect, it } from "vitest";
import { DPDP_DDL } from "../src/drizzle.js";
import { createDpdp, type DataAccess, type DpdpConfig, defineConfig, memoryData, memoryFiles, memoryStore } from "../src/index.js";
import { backends } from "./pg-backends.js";

const DAY = 24 * 60 * 60 * 1000;
const name = { category: "identity", purposes: ["account"], erase: { value: "Deleted player" } } as const;
const shared = { reason: "The opponent's history", keep: "0d", then: "anonymise" } as const;
const config = defineConfig({
  fiduciary: { name: "Chess" },
  purposes: { account: { basis: "legitimate-use", legitimateUse: "7(a)", retain: "while-active" } },
  data: {
    users: { table: "users", subject: "id", fields: { username: { category: "identity", purposes: ["account"] }, email: { category: "contact", purposes: ["account"] } } },
    games_white: { table: "games", subject: "white_user_id", legalHold: shared, fields: { white_name: name } },
    games_black: { table: "games", subject: "black_user_id", legalHold: shared, fields: { black_name: name } },
    invites: { table: "invites", subject: "user_id", fields: { to_email: { category: "contact", purposes: ["account"] } } },
    invoices: { table: "invoices", subject: "user_id", legalHold: { reason: "GST", keep: "8y", then: "anonymise" }, fields: { billing_name: { category: "identity", purposes: ["account"] } } },
  },
  minimumRetention: "1y",
}) as DpdpConfig<string>;

const schema = {
  users: pgTable("users", { id: text("id").primaryKey(), username: text("username"), email: text("email") }),
  games: pgTable("games", { id: integer("id").primaryKey(), white_user_id: text("white_user_id"), white_name: text("white_name"), black_user_id: text("black_user_id"), black_name: text("black_name") }),
  invites: pgTable("invites", { id: integer("id").primaryKey(), user_id: text("user_id"), to_email: text("to_email") }),
  invoices: pgTable("invoices", { id: integer("id").primaryKey(), user_id: text("user_id"), billing_name: text("billing_name") }),
};
const SQL = `
  CREATE TABLE users (id text PRIMARY KEY, username text, email text);
  CREATE TABLE games (id int PRIMARY KEY, white_user_id text REFERENCES users ON DELETE SET NULL, white_name text, black_user_id text REFERENCES users ON DELETE SET NULL, black_name text);
  CREATE TABLE invites (id int PRIMARY KEY, user_id text REFERENCES users ON DELETE SET NULL, to_email text);
  CREATE TABLE invoices (id int PRIMARY KEY, user_id text, billing_name text);
  INSERT INTO users VALUES ('a', 'asha', 'asha@example.in'), ('b', 'bala', 'bala@example.in'), ('c', 'asha', 'asha.k@example.in');
  INSERT INTO games VALUES (1, 'a', 'asha', 'b', 'bala'), (2, 'c', 'asha', 'a', 'asha');
  INSERT INTO invites VALUES (1, 'b', 'asha@example.in');
  INSERT INTO invoices VALUES (1, 'a', 'Asha Rao');`;

describe.each(backends)("retention.run({ verify: true }) with $name", (backend) => {
  async function setup() {
    const client = new PGlite();
    await client.exec(DPDP_DDL + SQL);
    let t = Date.parse("2026-12-26T10:00:00.000Z");
    const store = backend.store(client);
    const dpdp = createDpdp({ config, store, data: backend.data(client, schema), now: () => new Date(t) });
    await dpdp.erasure.deleteAccount("a");
    t += 366 * DAY;
    return { client, store, dpdp };
  }

  it("records that nothing is left, next to another player with the same name", async () => {
    const { client, dpdp } = await setup();
    const report = await dpdp.retention.run({ verify: true });
    expect(report.failed).toEqual([]);
    expect(report.checks).toEqual([
      {
        subjectId: "a",
        checkedAt: "2027-12-27T10:00:00.000Z",
        ok: true,
        left: [], // player c is an asha too, and b invited her: their rows say whose they are
        waiting: [{ kind: "erase-fields", status: "pending", table: "invoices", dueAt: expect.stringMatching(/^2034-/) }],
        unchecked: [],
      },
    ]);
    const saved = (await dpdp.retention.tasks({ subjectId: "a" })).find((x) => x.table === "users")!;
    expect(saved).toMatchObject({ status: "done", note: "Checked 2027-12-27T10:00:00.000Z: nothing left; 1 task(s) still to come" });
    expect(report.done.find((x) => x.table === "users")!.note).toBe(saved.note);
    await client.close();
  });

  it("finds a copy of the name in a row that lost its link, and never records the name", async () => {
    const { client, dpdp } = await setup();
    // An old deletion, by code that let ON DELETE SET NULL run first, left these behind.
    await client.exec("INSERT INTO games VALUES (3, NULL, 'asha', 'b', 'bala'), (4, NULL, 'asha', 'b', 'bala'); INSERT INTO invites VALUES (2, NULL, 'asha@example.in')");
    const report = await dpdp.retention.run({ verify: true });
    expect(report.checks![0]).toMatchObject({
      ok: false,
      left: [
        { field: "games_white.white_name", count: 2, linked: false },
        { field: "invites.to_email", count: 1, linked: false },
      ],
    });
    const task = (await dpdp.retention.tasks({ subjectId: "a" })).find((x) => x.table === "users")!;
    expect(task.note).toContain("left in games_white.white_name (2, no longer linked), invites.to_email (1, no longer linked)");
    expect(JSON.stringify([report, await client.query("SELECT * FROM dpdp_erasure_tasks")])).not.toMatch(/asha/i);
    await client.close();
  });

  it("does nothing extra unless asked", async () => {
    const { client, dpdp } = await setup();
    const report = await dpdp.retention.run();
    expect(report.checks).toBeUndefined();
    expect(report.done.every((x) => x.note === undefined)).toBe(true);
    await client.close();
  });
});

describe("erasure.verify()", () => {
  function setup(options: { data?: DataAccess; files?: Record<string, string[]>; config?: DpdpConfig<string> } = {}) {
    const tables = memoryData({
      users: [{ id: "a", username: "asha", email: "asha@example.in" }],
      games: [{ id: 1, white_user_id: "a", white_name: "asha", black_user_id: "b", black_name: "bala" }],
      invites: [],
      invoices: [],
    });
    let t = Date.parse("2026-12-26T10:00:00.000Z");
    const store = memoryStore();
    const files = options.files ? memoryFiles(options.files) : undefined;
    const dpdp = createDpdp({ config: options.config ?? config, store, data: options.data ?? tables, ...(files ? { files } : {}), now: () => new Date(t) });
    return { dpdp, tables, store, advance: (days: number) => void (t += days * DAY) };
  }

  it("lists what's still there before erasure, what's waiting, and then nothing", async () => {
    const { dpdp, advance } = setup();
    expect((await dpdp.erasure.verify("a")).left).toEqual([
      { field: "users.username", count: 1, linked: true },
      { field: "users.email", count: 1, linked: true },
      { field: "games_white.white_name", count: 1, linked: true },
    ]);
    await dpdp.erasure.deleteAccount("a");
    const scheduled = await dpdp.erasure.verify("a");
    expect(scheduled).toMatchObject({ ok: true, left: [] });
    expect(scheduled.waiting).toHaveLength(5);
    advance(9 * 366);
    await dpdp.retention.run();
    expect(await dpdp.erasure.verify("a")).toMatchObject({ ok: true, left: [], waiting: [], unchecked: [] });
  });

  it("finds unlinked rows by values you know, and refuses a field that isn't in the data map", async () => {
    const { dpdp, tables } = setup();
    tables.tables.users = [];
    tables.tables.games = [{ id: 1, white_user_id: null, white_name: "asha", black_user_id: "b", black_name: "bala" }];
    expect((await dpdp.erasure.verify("a")).left).toEqual([]);
    expect((await dpdp.erasure.verify("a", { known: { "users.username": "asha" } })).left).toEqual([{ field: "games_white.white_name", count: 1, linked: false }]);
    for (const bad of ["users.nope", "users", "users.*"]) {
      await expect(dpdp.erasure.verify("a", { known: { [bad]: "x" } })).rejects.toMatchObject({ code: "unknown-field" });
    }
  });

  it("isn't ok when a table can't be searched, and doesn't pass on the database's message", async () => {
    const base = memoryData({ users: [], games: [], invites: [], invoices: [] });
    const data: DataAccess = { ...base, read: async (table, ...rest) => (table === "invites" ? Promise.reject(new Error("bad value asha@example.in")) : base.read(table, ...rest)) };
    const check = await setup({ data }).dpdp.erasure.verify("a");
    expect(check).toMatchObject({ ok: false, left: [], unchecked: ["invites"] });
    expect(JSON.stringify(check)).not.toContain("asha@");
  });

  it("counts a failed task's data as left", async () => {
    const { dpdp, tables, advance } = setup();
    await dpdp.erasure.deleteAccount("a");
    advance(366);
    const erase = tables.eraseFields;
    tables.eraseFields = async () => Promise.reject(new Error("locked"));
    await dpdp.retention.run();
    tables.eraseFields = erase;
    const check = await dpdp.erasure.verify("a");
    expect(check.ok).toBe(false);
    expect(check.left).toContainEqual({ field: "games_white.white_name", count: 1, linked: true });
    expect(check.waiting).toContainEqual(expect.objectContaining({ table: "games_white", status: "failed" }));
  });

  it("looks for files, and deletes the account whatever happens to the check", async () => {
    const withFiles = { ...config, files: { avatars: { bucket: "avatars", path: "{subjectId}/", category: "identity", purposes: ["account"] } } } as DpdpConfig<string>;
    expect((await setup({ config: withFiles, files: { avatars: ["a/1.jpg", "a/2.jpg", "b/1.jpg"] } }).dpdp.erasure.verify("a")).left).toContainEqual({ field: "files.avatars", count: 2, linked: true });
    expect((await setup({ config: withFiles }).dpdp.erasure.verify("a").catch((e) => e.code ?? e)).unchecked).toEqual(["files.avatars"]);

    const { dpdp, tables, advance } = setup();
    await dpdp.erasure.deleteAccount("a");
    advance(366);
    tables.read = async () => Promise.reject(new Error("read-only replica is down"));
    const report = await dpdp.retention.run({ verify: true });
    expect(report.done.map((x) => x.table)).toContain("users");
    expect(tables.tables.users).toEqual([]);
    expect(report.checks![0]).toMatchObject({ ok: false, unchecked: expect.arrayContaining(["users"]) });
  });

  it("runs from daily()", async () => {
    const { dpdp, advance } = setup();
    await dpdp.erasure.deleteAccount("a");
    advance(366);
    expect((await dpdp.daily({ verify: true })).retention!.checks).toHaveLength(1);
  });
});
