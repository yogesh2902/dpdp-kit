// Deleting an account must not cut the link to the person's other rows before they're erased.
// With ON DELETE SET NULL, deleting the users row first left them in place and reported them done.
import { PGlite } from "@electric-sql/pglite";
import { describe, expect, it } from "vitest";
import { DPDP_DDL } from "../src/drizzle.js";
import { audit, checkSchema, createDpdp, type DpdpConfig, defineConfig, sqlSchema } from "../src/index.js";
import { initConfig } from "../src/init.js";
import { deletionRank } from "../src/people.js";
import { postgresData, postgresStore } from "../src/postgres.js";

const DAY = 24 * 60 * 60 * 1000;
const account = { basis: "legitimate-use", legitimateUse: "7(a)", retain: "while-active" } as const;
const deletedPlayer = { category: "identity", purposes: ["account"], erase: { value: "Deleted player" } } as const;
const shared = { reason: "The opponent's history", keep: "0d", then: "anonymise" } as const;

const SQL = `
  CREATE TABLE users (id text PRIMARY KEY, username text NOT NULL UNIQUE);
  CREATE TABLE posts (id text PRIMARY KEY, user_id text REFERENCES users(id) ON DELETE SET NULL, body text NOT NULL);
  CREATE TABLE games (
    id text PRIMARY KEY,
    white_user_id text REFERENCES users(id) ON DELETE SET NULL, white_name text NOT NULL,
    black_user_id text REFERENCES users(id) ON DELETE SET NULL, black_name text NOT NULL);`;

const config = defineConfig({
  fiduciary: { name: "Chess" },
  purposes: { account },
  data: {
    // The account comes first here, as people write it and as init does.
    users: { table: "users", subject: "id", fields: { username: { category: "identity", purposes: ["account"], erase: { value: ({ subjectId }) => `erased-${subjectId}` } } } },
    posts: { table: "posts", subject: "user_id", fields: { body: { category: "content", purposes: ["account"], erase: "redact" } } },
    games_white: { table: "games", subject: "white_user_id", legalHold: shared, fields: { white_name: deletedPlayer } },
    games_black: { table: "games", subject: "black_user_id", legalHold: shared, fields: { black_name: deletedPlayer } },
  },
  minimumRetention: "1y",
}) as DpdpConfig<string>;

async function setup(settings = config) {
  const client = new PGlite();
  const query = async (text: string, params: readonly unknown[]) => (await client.query<Record<string, unknown>>(text, [...params])).rows;
  await client.exec(DPDP_DDL + SQL);
  await client.exec(`
    INSERT INTO users VALUES ('a', 'asha'), ('b', 'bala');
    INSERT INTO posts VALUES ('p1', 'a', 'Hello'), ('p2', 'b', 'Hi');
    INSERT INTO games VALUES ('g1', 'a', 'asha', 'b', 'bala'), ('g2', 'b', 'bala', 'a', 'asha');`);
  let t = Date.parse("2026-12-15T10:00:00.000Z");
  const store = postgresStore(query);
  const dpdp = createDpdp({ config: settings, store, data: postgresData(query), now: () => new Date(t) });
  const rows = async (sql: string) => (await client.query(sql)).rows;
  return { client, store, dpdp, rows, now: () => new Date(t).toISOString(), advance: (ms: number) => void (t += ms) };
}
const names = "SELECT id, white_name, black_name FROM games ORDER BY id";
const erased = [
  { id: "g1", white_name: "Deleted player", black_name: "bala" },
  { id: "g2", white_name: "bala", black_name: "Deleted player" },
];

describe("deleting an account, with ON DELETE SET NULL", () => {
  it("erases the person's other rows before the account, and keeps the opponent's games", async () => {
    const { client, dpdp, rows, advance } = await setup();
    await dpdp.erasure.deleteAccount("a");
    advance(366 * DAY);
    const report = await dpdp.retention.run();
    expect(report.failed).toEqual([]);
    expect(report.done.map((t) => [t.table, t.affected]).sort()).toEqual([["games_black", 1], ["games_white", 1], ["posts", 1], ["users", 1]]);
    expect(report.done.at(-1)!.table).toBe("users");
    expect(await rows(names)).toEqual(erased);
    expect(await rows("SELECT id FROM posts")).toEqual([{ id: "p2" }]);
    expect(await rows("SELECT id FROM users")).toEqual([{ id: "b" }]);
    await client.close();
  });

  it("does so when the batch limit leaves the other rows out", async () => {
    const { client, dpdp, rows, advance } = await setup();
    await dpdp.erasure.deleteAccount("a");
    advance(366 * DAY);
    for (let i = 0; i < 4; i++) await dpdp.retention.run({ limit: 1 });
    expect(await rows(names)).toEqual(erased);
    expect((await dpdp.retention.tasks({ subjectId: "a" })).map((t) => [t.status, t.affected])).toEqual(Array(4).fill(["done", 1]));
    await client.close();
  });

  it("leaves the account for a later run while another server is still erasing the other rows", async () => {
    const { client, store, dpdp, rows, now, advance } = await setup();
    const { tasks } = await dpdp.erasure.deleteAccount("a");
    advance(366 * DAY);
    const white = tasks.find((t) => t.table === "games_white")!;
    expect(await store.claimTask({ id: white.id, now: now(), staleBefore: now(), maxAttempts: 5 })).toBe(true);
    const report = await dpdp.retention.run();
    expect(report.done.map((t) => t.table).sort()).toEqual(["games_black", "posts"]);
    expect(await rows("SELECT id FROM users ORDER BY id")).toEqual([{ id: "a" }, { id: "b" }]);
    // That server died: its task is picked up again, and the account follows in the same run.
    advance(16 * 60 * 1000);
    expect((await dpdp.retention.run()).done.map((t) => t.table)).toEqual(["games_white", "users"]);
    expect(await rows(names)).toEqual(erased);
    await client.close();
  });

  it("waits for a failed table to be retried, then goes", async () => {
    const { client, dpdp, rows, advance } = await setup();
    await client.exec("ALTER TABLE games ADD CONSTRAINT short CHECK (length(white_name) < 10)");
    await dpdp.erasure.deleteAccount("a");
    advance(366 * DAY);
    const report = await dpdp.retention.run();
    expect(report.failed.map((t) => t.table)).toEqual(["games_white"]);
    expect(report.done.map((t) => t.table)).not.toContain("users");
    await client.exec("ALTER TABLE games DROP CONSTRAINT short");
    expect((await dpdp.retention.run()).done.map((t) => t.table)).toEqual(["games_white", "users"]);
    expect(await rows(names)).toEqual(erased);
    await client.close();
  });

  it("erases rows the person wrote while the account's deletion was retried", async () => {
    const { client, dpdp, rows, advance } = await setup();
    // A table outside the data map, linked without ON DELETE, blocks deleting the account for now.
    await client.exec("CREATE TABLE sessions (user_id text REFERENCES users(id)); INSERT INTO sessions VALUES ('a')");
    await dpdp.erasure.deleteAccount("a");
    advance(366 * DAY);
    const first = await dpdp.retention.run();
    expect(first.failed.map((t) => t.table)).toEqual(["users"]);
    expect(await rows(names)).toEqual(erased);
    // The account still works, and Asha plays another game before the retry.
    await client.exec("INSERT INTO games VALUES ('g3', 'a', 'asha', 'b', 'bala'); DELETE FROM sessions");
    advance(60 * 60 * 1000);
    expect((await dpdp.retention.run()).done.map((t) => t.table)).toEqual(["users"]);
    expect(await rows(names)).toEqual([...erased, { id: "g3", white_name: "Deleted player", black_name: "bala" }]);
    await client.close();
  });

  it("erases rows written between the person's other tables and the account in one run", async () => {
    const { client, store, rows, advance } = await setup();
    const query = async (text: string, params: readonly unknown[]) => (await client.query<Record<string, unknown>>(text, [...params])).rows;
    const data = postgresData(query);
    let played = false;
    const racing = {
      ...data,
      async eraseFields(...args: Parameters<typeof data.eraseFields>) {
        const changed = await data.eraseFields(...args);
        // A game starts right after the last of Asha's games were renamed.
        if (args[1] === "black_user_id" && !played) {
          played = true;
          await client.exec("INSERT INTO games VALUES ('g3', 'b', 'bala', 'a', 'asha')");
        }
        return changed;
      },
    };
    let t = Date.parse("2026-12-15T10:00:00.000Z");
    const dpdp = createDpdp({ config, store, data: racing, now: () => new Date(t) });
    await dpdp.erasure.deleteAccount("a");
    t += 366 * DAY;
    advance(366 * DAY);
    expect((await dpdp.retention.run()).failed).toEqual([]);
    expect(played).toBe(true);
    expect(await rows(names)).toEqual([...erased, { id: "g3", white_name: "bala", black_name: "Deleted player" }]);
    await client.close();
  });

  it("doesn't wait for rows a legal hold keeps for years", async () => {
    const held = { ...config, data: { ...config.data, posts: { ...config.data.posts!, legalHold: { reason: "Law", keep: "8y", then: "delete" } } } } as DpdpConfig<string>;
    const { client, dpdp, rows, advance } = await setup(held);
    await dpdp.erasure.deleteAccount("a");
    advance(366 * DAY);
    expect((await dpdp.retention.run()).done.map((t) => t.table)).toContain("users");
    expect(await rows("SELECT id FROM posts ORDER BY id")).toEqual([{ id: "p1" }, { id: "p2" }]);
    await client.close();
  });
});

describe("deletionRank", () => {
  it("puts a person's own row last", () => {
    const rank = (table: string, subject: string) => deletionRank({ table, subject });
    expect([rank("users", "id"), rank("auth.users", "id"), rank("profiles", "id"), rank("User", "_id"), rank("players", "player_id"), rank("UserAccounts", "userAccountId")]).toEqual([2, 2, 2, 2, 2, 2]);
    expect([rank("customers", "user_id"), rank("users", "uid")]).toEqual([1, 1]);
    expect([rank("orders", "user_id"), rank("games", "white_user_id"), rank("Order", "userId")]).toEqual([0, 0, 0]);
  });
});

describe("audit --schema: rows that lose their link before they're erased", () => {
  const found = (c: DpdpConfig<string>, sql = SQL) => checkSchema(c, sqlSchema(sql)).filter((i) => /link-lost/.test(i.code));

  it("passes when the rows are erased before the account", () => {
    expect(audit(config).filter((i) => i.level === "error")).toEqual([]);
    expect(found(config)).toEqual([]);
  });

  it("warns when a longer wait leaves them for after it", () => {
    const later = {
      ...config,
      purposes: { account, updates: { basis: "consent", retain: { afterWithdrawal: "30d" } } },
      data: { ...config.data, posts: { table: "posts", subject: "user_id", fields: { body: { category: "content", purposes: ["updates"], erase: "redact" } } } },
      minimumRetention: undefined,
    } as unknown as DpdpConfig<string>;
    const [issue, ...rest] = found(later);
    expect(rest).toEqual([]);
    expect(issue).toMatchObject({ level: "warning", code: "erasure-link-lost", path: "schema.posts.user_id", since: "0.9" });
    expect(issue!.message).toContain("due to be erased later than users");
    expect(found(later, SQL.replace("ON DELETE SET NULL, body", "ON DELETE CASCADE, body"))).toEqual([]);
    expect(found({ ...later, minimumRetention: "1y" })).toEqual([]); // both wait a year
  });

  it("warns when the data map doesn't show which table is the account", () => {
    const sql = `CREATE TABLE logins (login text PRIMARY KEY, email text);
      CREATE TABLE posts (id text PRIMARY KEY, author text REFERENCES logins(login) ON DELETE SET NULL, body text);`;
    const odd = {
      ...config,
      data: {
        logins: { table: "logins", subject: "login", fields: { email: { category: "contact", purposes: ["account"] } } },
        posts: { table: "posts", subject: "author", fields: { body: { category: "content", purposes: ["account"] } } },
      },
    } as DpdpConfig<string>;
    expect(found(odd, sql).map((i) => [i.path, i.message.includes("must go last")])).toEqual([["schema.posts.author", true]]);
  });

  it("still errors when a legal hold outlasts the account", () => {
    const held = { ...config, data: { ...config.data, posts: { ...config.data.posts!, legalHold: { reason: "Law", keep: "8y", then: "delete" } } } } as DpdpConfig<string>;
    expect(found(held).map((i) => [i.level, i.code])).toEqual([["error", "held-link-lost"]]);
  });
});

describe("usernames and nicknames", () => {
  const sql = "CREATE TABLE users (id text PRIMARY KEY, username text NOT NULL UNIQUE, nickname text); CREATE TABLE mailers (id text PRIMARY KEY, smtp_username text);";

  it("are warnings in the audit, which don't fail --strict in 0.9", () => {
    const empty = { ...config, data: {} } as DpdpConfig<string>;
    expect(checkSchema(empty, sqlSchema(sql)).map((i) => [i.level, i.path, i.since])).toEqual([
      ["warning", "schema.users.username", "0.9"],
      ["warning", "schema.users.nickname", "0.9"],
      ["warning", "schema.mailers.smtp_username", "0.9"],
    ]);
  });

  it("are mapped by init, with a different placeholder for each person", () => {
    const text = initConfig(sqlSchema(sql), { name: "Chess" });
    expect(text).toContain('username: { category: "identity", purposes: ["account"], erase: { value: ({ subjectId }) => `erased-${subjectId}` } }, // TODO: confirm');
    expect(text).toContain('nickname: { category: "identity", purposes: ["account"] }, // TODO: confirm');
  });
});
