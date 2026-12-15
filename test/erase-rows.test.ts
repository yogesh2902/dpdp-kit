import { describe, expect, it } from "vitest";
import { audit, checkSchema, createDpdp, type DpdpConfig, defineConfig, memoryData, memoryStore, planErasure, sqlSchema } from "../src/index.js";
import { formatEvidence, staticEvidence } from "../src/evidence.js";

const DAY = 24 * 60 * 60 * 1000;

/** Ratings exist for one purpose; the waitlist has two, and one field serves both. */
const config = defineConfig({
  fiduciary: { name: "Spots" },
  purposes: {
    account: { basis: "legitimate-use", legitimateUse: "7(a)", retain: "while-active" },
    ratings: { basis: "legitimate-use", legitimateUse: "7(a)", retain: "while-active" },
    launch: { basis: "consent", retain: { afterWithdrawal: "0d" } },
    whatsapp: { basis: "consent", retain: { afterWithdrawal: "7d" } },
  },
  data: {
    users: { table: "users", subject: "id", fields: { name: { category: "identity", purposes: ["account", "ratings"] } } },
    ratings: { table: "ratings", subject: "user_id", erase: "rows", fields: { stars: { category: "behavioural", purposes: ["ratings"] } } },
    waitlist: {
      table: "waitlist",
      subject: "user_id",
      erase: "rows",
      fields: { email: { category: "contact", purposes: ["launch"] }, phone: { category: "contact", purposes: ["launch", "whatsapp"] } },
    },
  },
});
const actions = (plan: { tables: Array<{ key: string; action: string }> }) => Object.fromEntries(plan.tables.map((t) => [t.key, t.action]));

function setup() {
  let t = Date.parse("2026-12-15T10:00:00.000Z");
  const data = memoryData({
    users: [{ id: "u1", name: "Asha" }],
    ratings: [{ id: "r1", user_id: "u1", stars: 4 }, { id: "r2", user_id: "u1", stars: 5 }, { id: "r3", user_id: "u2", stars: 1 }],
    waitlist: [{ id: "w1", user_id: "u1", email: "a@example.in", phone: "98xxxxxx01" }],
  });
  return { dpdp: createDpdp({ config, store: memoryStore(), data, now: () => new Date(t) }), data, advance: (days: number) => void (t += days * DAY) };
}

describe('a table with erase: "rows"', () => {
  it("loses the person's rows when an objection ends its only purpose", async () => {
    const { dpdp, data } = setup();
    const { erasure } = await dpdp.consent.object("u1", ["ratings"]);
    expect(actions(erasure)).toEqual({ users: "keep", ratings: "delete-rows" });
    const report = await dpdp.retention.run();
    expect(report.done).toMatchObject([{ kind: "delete-rows", table: "ratings", affected: 2 }]);
    expect(data.tables.ratings).toEqual([{ id: "r3", user_id: "u2", stars: 1 }]);
    expect(data.tables.users).toEqual([{ id: "u1", name: "Asha" }]);
  });

  it("keeps the row while a purpose needs a field in it, then deletes it", async () => {
    const { dpdp, data, advance } = setup();
    await dpdp.consent.grant("u1", ["launch", "whatsapp"]);
    expect(actions((await dpdp.consent.withdraw("u1", ["launch"])).erasure)).toEqual({ waitlist: "erase-fields" });
    await dpdp.retention.run();
    expect(data.tables.waitlist).toEqual([{ id: "w1", user_id: "u1", email: null, phone: "98xxxxxx01" }]);

    expect(actions((await dpdp.consent.withdraw("u1", ["whatsapp"])).erasure)).toEqual({ waitlist: "delete-rows" });
    advance(6);
    await dpdp.retention.run();
    expect(data.tables.waitlist).toHaveLength(1); // whatsapp's afterWithdrawal is 7 days
    advance(1);
    await dpdp.retention.run();
    expect(data.tables.waitlist).toEqual([]);
  });

  it("deletes the rows when the other purpose was never consented to", async () => {
    const { dpdp } = setup();
    await dpdp.consent.grant("u1", ["whatsapp"]);
    expect(actions((await dpdp.consent.withdraw("u1", ["whatsapp"])).erasure)).toEqual({ waitlist: "delete-rows" });
  });

  it("keeps the rows if the objection is lifted in time, or consent is given again", async () => {
    const { dpdp, data, advance } = setup();
    await dpdp.consent.object("u1", ["ratings"]);
    await dpdp.consent.liftObjection("u1", ["ratings"]);
    await dpdp.consent.grant("u1", ["launch", "whatsapp"]);
    await dpdp.consent.withdraw("u1", ["launch", "whatsapp"]);
    await dpdp.consent.grant("u1", ["whatsapp"]);
    advance(30);
    await dpdp.retention.run();
    expect(data.tables.ratings).toHaveLength(3);
    // whatsapp needs the phone again, so the row stays; only the email goes.
    expect(data.tables.waitlist).toEqual([{ id: "w1", user_id: "u1", email: null, phone: "98xxxxxx01" }]);
  });

  it("deletes rows on inactivity too, but a legal hold comes first", () => {
    const input = { subjectId: "u1", reason: "inactivity" as const, ended: ["ratings"], remaining: ["account"] };
    expect(actions(planErasure(config, input))).toMatchObject({ ratings: "delete-rows" });
    const held = { ...config, data: { ratings: { ...config.data.ratings!, legalHold: { reason: "tax", keep: "8y" as const, then: "anonymise" as const } } } };
    expect(actions(planErasure(held, input))).toEqual({ ratings: "hold" });
  });

  it("changes nothing for tables without it", () => {
    const { erase: _, ...ratings } = config.data.ratings!;
    for (const table of [ratings, { ...ratings, erase: "fields" as const }]) {
      const plan = planErasure({ ...config, data: { ratings: table } }, { subjectId: "u1", reason: "objection", ended: ["ratings"], remaining: ["account"] });
      expect(actions(plan)).toEqual({ ratings: "erase-fields" });
    }
  });
});

describe('the audit and erase: "rows"', () => {
  const schema = sqlSchema(`
    create table users (id uuid primary key, name text);
    create table ratings (id uuid primary key, user_id uuid not null, stars smallint not null);
    create table waitlist (id uuid primary key, user_id uuid not null, email text not null, phone text not null);
  `);
  const eraseIssues = (c: DpdpConfig<string>) => checkSchema(c, schema).filter((i) => i.code.startsWith("erase-"));

  it("accepts NOT NULL columns that only go with their row, and still checks the others", () => {
    // waitlist.email can be erased while whatsapp keeps the row; phone can't be erased without email.
    const issues = eraseIssues(config);
    expect(issues.map((i) => i.path)).toEqual(["data.waitlist.fields.email.erase"]);
    expect(issues[0]!.message).toContain("this field can be erased while the row stays");
  });

  it("suggests it where it's missing", () => {
    const { erase: _, ...ratings } = config.data.ratings!;
    const [issue] = eraseIssues({ ...config, data: { ratings } });
    expect(issue!.message).toContain('set erase: "rows" on the table');
  });

  it("agrees with the planner for every mix of purposes", () => {
    const all = ["account", "ratings", "launch"];
    const subsets = [1, 2, 3, 4, 5, 6, 7].map((bits) => all.filter((_, i) => bits & (1 << i)));
    const table = sqlSchema("create table t (id uuid primary key, user_id uuid not null, stars smallint not null, score smallint not null);");
    for (const a of subsets) {
      for (const b of subsets) {
        const c = { ...config, data: { t: { table: "t", subject: "user_id", erase: "rows", fields: { stars: { category: "behavioural", purposes: a }, score: { category: "behavioural", purposes: b, erase: { value: 0 } } } } } } as DpdpConfig<string>;
        const flagged = checkSchema(c, table).some((i) => i.path === "data.t.fields.stars.erase");
        let nulled = false;
        for (const ended of subsets) {
          for (const remaining of [[], ...subsets]) {
            if (ended.some((p) => remaining.includes(p))) continue;
            const t = planErasure(c, { subjectId: "u", reason: "withdrawal", ended, remaining }).tables[0];
            if (t?.action === "erase-fields" && t.fields.some((f) => f.field === "stars" && f.action === "erase")) nulled = true;
          }
        }
        expect({ a, b, flagged }).toEqual({ a, b, flagged: nulled });
      }
    }
  });

  it("rejects a field setting put on a table", () => {
    const wrong = { ...config, data: { ratings: { ...config.data.ratings!, erase: "redact" } } } as unknown as DpdpConfig<string>;
    expect(audit(wrong).filter((i) => i.code === "invalid-erase")).toMatchObject([{ level: "error", path: "data.ratings.erase" }]);
    expect(audit(config).filter((i) => i.code === "invalid-erase")).toEqual([]);
  });

  it("shows in the evidence report", () => {
    expect(formatEvidence(staticEvidence(config))).toContain("**ratings** (`ratings`): rows deleted when no purpose needs them");
  });
});
