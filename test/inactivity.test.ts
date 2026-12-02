import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import {
  audit,
  type ConsentStore,
  createDpdp,
  type DataAccess,
  defineConfig,
  DpdpError,
  type DpdpEvents,
  formatEvidence,
  handle,
  inactivityStatus,
  memoryData,
  memoryStore,
  warningNotice,
} from "../src/index.js";
import { addPeriod, inactivityBounds } from "../src/inactivity.js";
import { SQLITE_DDL, sqliteData, sqliteStore } from "../src/sqlite.js";
import type { SubjectStore } from "../src/subjects.js";
import { config as base } from "./fixtures/config.js";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const at = (iso: string) => Date.parse(iso);

// The fixture shop, keeping only account data after inactivity. Order addresses now serve order
// updates, so inactivity ends their purpose too, and the GST legal hold keeps them.
const config = defineConfig({
  ...base,
  data: {
    ...base.data,
    orders: { table: "orders", subject: "user_id", fields: { address: { category: "contact", purposes: ["order_updates"] } }, legalHold: { reason: "GST records", keep: "8y", then: "anonymise" } },
  },
  inactivity: { class: "e-commerce", keep: ["account"] },
});

type Row = Record<string, unknown>;
interface Backend {
  name: string;
  make(): { store: ConsentStore & SubjectStore; data: DataAccess; rows(table: string): Row[] };
}

const seed = {
  users: ["u1", "u2", "u3"].map((id) => ({ id, phone: `98xxxxxx0${id[1]}`, name: `Person ${id}`, interests: "cricket" })),
  orders: ["u1", "u2", "u3"].map((user_id, i) => ({ id: i + 1, user_id, address: "12 MG Road" })),
  analytics_events: ["u1", "u2", "u3"].map((user_id, i) => ({ id: i + 1, user_id, device: "Pixel 7" })),
};

const backends: Backend[] = [
  {
    name: "memory",
    make() {
      const data = memoryData(structuredClone(seed));
      return { store: memoryStore(), data, rows: (t) => data.tables[t] ?? [] };
    },
  },
  {
    name: "SQLite",
    make() {
      const db = new DatabaseSync(":memory:");
      db.exec(SQLITE_DDL);
      db.exec(`CREATE TABLE users (id text PRIMARY KEY, phone text, name text, interests text);
        CREATE TABLE orders (id integer PRIMARY KEY, user_id text, address text);
        CREATE TABLE analytics_events (id integer PRIMARY KEY, user_id text, device text);`);
      for (const [table, rows] of Object.entries(seed)) {
        for (const row of rows) {
          const cols = Object.keys(row);
          db.prepare(`INSERT INTO ${table} (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`).run(...(Object.values(row) as string[]));
        }
      }
      return { store: sqliteStore(db), data: sqliteData(db), rows: (t) => db.prepare(`SELECT * FROM ${t} ORDER BY id`).all() as Row[] };
    },
  },
];

function setup(backend: Backend, start = "2026-12-01T00:00:00.000Z") {
  const { store, data, rows } = backend.make();
  let t = at(start);
  const dpdp = createDpdp({ config, store, data, now: () => new Date(t) });
  const events: Array<{ name: string; payload: unknown }> = [];
  for (const name of ["inactivity.scheduled", "inactivity.cancelled"] as const) dpdp.on(name, (payload) => void events.push({ name, payload }));
  return {
    dpdp,
    store,
    rows,
    events,
    set: (iso: string) => void (t = at(iso)),
    advance: (ms: number) => void (t += ms),
    flush: () => new Promise((r) => setTimeout(r, 0)),
  };
}

// The Rules commence at midnight in India on 13 May 2027, so the period of anyone last active
// before then ends three years later, at 2030-05-12T18:30:00Z.
const PERIOD_END = "2030-05-12T18:30:00.000Z";
const WARN_AT = "2030-05-05T18:30:00.000Z";

describe("inactivity timing", () => {
  const cfg = config.inactivity!;
  const subject = (lastActiveAt: string, warnedAt?: string) => ({ subjectId: "u1", lastActiveAt, ...(warnedAt ? { warnedAt } : {}), data: {}, version: 1, updatedAt: lastActiveAt });

  it("counts from the commencement of the Rules, or later activity, in calendar years", () => {
    expect(inactivityStatus(cfg, subject("2025-01-01T00:00:00.000Z"))).toMatchObject({ periodEnd: PERIOD_END, warnAt: WARN_AT, state: "active" });
    expect(inactivityStatus(cfg, subject("2028-02-29T10:00:00.000Z"))!.periodEnd).toBe("2031-03-01T10:00:00.000Z");
    expect(inactivityStatus({ ...cfg, after: "1y", warnBefore: "48h" }, subject("2029-06-01T00:00:00.000Z"))).toMatchObject({
      periodEnd: "2030-06-01T00:00:00.000Z",
      warnAt: "2030-05-30T00:00:00.000Z",
    });
    expect(new Date(addPeriod(at("2030-05-12T18:30:00.000Z"), "3y", -1)).toISOString()).toBe("2027-05-12T18:30:00.000Z");
  });

  it("counts from countFrom when it is set: the other reading of the Rules' commencement", () => {
    const published = { ...cfg, countFrom: "2025-11-13" };
    expect(inactivityStatus(published, subject("2025-01-01T00:00:00.000Z"))!.periodEnd).toBe("2028-11-12T18:30:00.000Z");
    expect(inactivityStatus(published, subject("2026-03-01T00:00:00.000Z"))!.periodEnd).toBe("2029-03-01T00:00:00.000Z");
    expect(inactivityBounds(published, "2028-11-13T00:00:00.000Z")).toHaveProperty("erase");
    expect(inactivityBounds(cfg, "2028-11-13T00:00:00.000Z")).not.toHaveProperty("erase");
  });

  it("erases at the end of the period, or 48 hours after a late warning, and only once warned", () => {
    const old = "2026-01-01T00:00:00.000Z";
    expect(inactivityStatus(cfg, subject(old), "2030-05-06T00:00:00.000Z")).toMatchObject({ state: "warning-due" });
    expect(inactivityStatus(cfg, subject(old), "2031-01-01T00:00:00.000Z")).toMatchObject({ state: "warning-due" });
    expect(inactivityStatus(cfg, subject(old, "2030-05-06T00:00:00.000Z"), "2030-05-12T18:00:00.000Z")).toMatchObject({ eraseOn: PERIOD_END, state: "warned" });
    expect(inactivityStatus(cfg, subject(old, "2030-05-06T00:00:00.000Z"), PERIOD_END)).toMatchObject({ state: "erasure-due" });
    expect(inactivityStatus(cfg, subject(old, "2030-05-12T00:00:00.000Z"), PERIOD_END)).toMatchObject({ eraseOn: "2030-05-14T00:00:00.000Z", state: "warned" });
    // A warning before the last activity doesn't count.
    expect(inactivityStatus(cfg, subject("2030-05-07T00:00:00.000Z", "2030-05-06T00:00:00.000Z"))).not.toHaveProperty("eraseOn");
  });

  it("drafts the warning from the config", () => {
    const notice = warningNotice(config, { lastActiveAt: "2026-12-01T00:00:00.000Z", eraseOn: PERIOD_END });
    expect(notice.text).toContain("We haven't seen you at Acme Pvt Ltd since 1 December 2026.");
    expect(notice.text).toContain("on or after 13 May 2030, unless you sign in");
    expect(notice.text).toContain("We will keep only what is needed for: account.");
    expect(notice.text).toContain("contact Meera Iyer");
    expect(notice.missing).toEqual([]);
    const { dpo: _, ...fiduciary } = config.fiduciary;
    expect(warningNotice({ ...config, fiduciary }, { lastActiveAt: "2026-12-01T00:00:00.000Z", eraseOn: PERIOD_END }).missing).toEqual(["contact"]);
  });
});

describe.each(backends)("inactivity erasure on $name", (backend) => {
  it("warns at the right time, waits for the warning, erases only what isn't kept, and respects legal holds", async () => {
    const { dpdp, rows, events, set, advance, flush } = setup(backend);
    await dpdp.activity.touch("u1");
    expect(await dpdp.inactivity.status("u1")).toMatchObject({ lastActiveAt: "2026-12-01T00:00:00.000Z", periodEnd: PERIOD_END, state: "active" });

    // Nothing at all before 13 May 2027, nor for three years after.
    for (const day of ["2027-05-12T00:00:00.000Z", "2027-06-01T00:00:00.000Z", "2030-05-05T18:00:00.000Z"]) {
      set(day);
      expect(await dpdp.inactivity.pending()).toEqual([]);
      expect((await dpdp.daily()).inactivity).toEqual({ warningsDue: 0, scheduled: 0 });
    }
    // A warning sent early isn't recorded.
    expect(await dpdp.inactivity.markWarned(["u1"], { channel: "email" })).toBe(0);

    set(WARN_AT);
    const [due] = await dpdp.inactivity.pending();
    expect(due).toMatchObject({ subjectId: "u1", lastActiveAt: "2026-12-01T00:00:00.000Z", eraseOn: PERIOD_END });
    expect(due!.notice.text).toContain("13 May 2030");

    // The period ends with no warning recorded: nothing is erased.
    set(PERIOD_END);
    advance(HOUR);
    expect((await dpdp.daily()).inactivity).toEqual({ warningsDue: 1, scheduled: 0 });
    expect(await dpdp.retention.tasks({ subjectId: "u1" })).toEqual([]);

    // Warned late: erasure waits 48 hours from the warning.
    expect(await dpdp.inactivity.markWarned(["u1", "u1"], { channel: "email" })).toBe(1);
    expect(await dpdp.inactivity.markWarned(["u1"])).toBe(0); // already recorded
    expect(await dpdp.inactivity.pending()).toEqual([]);
    expect(await dpdp.inactivity.status("u1")).toMatchObject({ eraseOn: "2030-05-14T19:30:00.000Z", state: "warned" });
    advance(47 * HOUR);
    expect((await dpdp.daily()).inactivity).toEqual({ warningsDue: 0, scheduled: 0 });
    advance(HOUR);
    expect((await dpdp.daily()).inactivity).toEqual({ warningsDue: 0, scheduled: 1 });
    expect((await dpdp.daily()).inactivity).toEqual({ warningsDue: 0, scheduled: 0 }); // once
    expect(await dpdp.inactivity.status("u1")).toMatchObject({ state: "erasure-scheduled", scheduledAt: "2030-05-14T19:30:00.000Z" });

    const tasks = await dpdp.retention.tasks({ subjectId: "u1" });
    expect(tasks.every((t) => t.reason === "inactivity")).toBe(true);
    // Due at once: minimumRetention's year counts from the last activity, years ago. Never whole rows.
    expect(tasks.filter((t) => t.table).map((t) => [t.table, t.kind, t.fields, t.dueAt]).sort()).toEqual([
      ["events", "erase-fields", ["device"], "2030-05-14T19:30:00.000Z"],
      ["orders", "erase-fields", ["address"], "2038-05-12T19:30:00.000Z"], // the GST hold: 8 years
      ["users", "erase-fields", ["interests"], "2030-05-14T19:30:00.000Z"],
    ]);
    await flush();
    expect(events.map((e) => e.name)).toEqual(["inactivity.scheduled"]);
    expect((events[0]!.payload as DpdpEvents["inactivity.scheduled"]).warnedAt).toBe("2030-05-12T19:30:00.000Z");

    // The retention runner, in the last daily(), erased them; kept and held fields are untouched.
    const ran = await dpdp.retention.tasks({ subjectId: "u1" });
    expect(ran.filter((t) => t.table && t.table !== "orders").map((t) => t.status)).toEqual(["done", "done"]);
    expect(ran.filter((t) => t.processor).every((t) => t.status === "manual")).toBe(true); // no hooks in this test
    expect(rows("users").find((r) => r.id === "u1")).toMatchObject({ phone: "98xxxxxx01", name: "Person u1", interests: null });
    expect(rows("analytics_events").find((r) => r.user_id === "u1")).toMatchObject({ device: null });
    expect(rows("orders").find((r) => r.user_id === "u1")).toMatchObject({ address: "12 MG Road" });
    expect(rows("users").find((r) => r.id === "u2")).toMatchObject({ interests: "cricket" });
  });

  it("ends the consents whose data it erases, once, and keeps the chain valid", async () => {
    const { dpdp, set, advance, events, flush } = setup(backend);
    await dpdp.consent.grant("u1", ["marketing_sms", "order_updates"]);
    set(WARN_AT);
    expect(await dpdp.inactivity.markWarned(["u1"], { channel: "email" })).toBe(1);
    set(PERIOD_END);
    advance(HOUR);
    expect((await dpdp.daily()).inactivity).toMatchObject({ scheduled: 1 });
    expect(await dpdp.consent.active("u1")).toEqual([]);
    expect(await dpdp.consent.check("u1", "marketing_sms")).toEqual({ allowed: false, reason: "not-granted" });
    const history = await dpdp.consent.history("u1");
    expect(history.map((e) => [e.action, e.channel, e.evidence?.["dpdp:reason"]])).toEqual([
      ["grant", undefined, undefined],
      ["withdraw", "dpdp-kit", "inactivity"],
    ]);
    expect(history[1]!.purposes.sort()).toEqual(["marketing_sms", "order_updates"]);
    expect(await dpdp.consent.verify("u1")).toEqual({ ok: true, events: 2 });
    await flush();
    expect((events.find((e) => e.name === "inactivity.scheduled")!.payload as DpdpEvents["inactivity.scheduled"]).withdrawn?.action).toBe("withdraw");
    // The kept purpose (a legitimate use here) still applies; nothing is withdrawn twice.
    expect(await dpdp.consent.has("u1", "account")).toBe(true);
    advance(DAY);
    await dpdp.daily();
    expect((await dpdp.consent.history("u1")).length).toBe(2);
  });

  it("forgets a deleted account: no warning, no ward listing, nothing scheduled", async () => {
    const { dpdp, store, set, advance } = setup(backend);
    await dpdp.activity.touch("u2");
    await dpdp.erasure.deleteAccount("u2");
    expect(await store.getSubject("u2")).toBeUndefined();
    set(WARN_AT);
    expect(await dpdp.inactivity.pending()).toEqual([]);
    set(PERIOD_END);
    advance(DAY);
    expect((await dpdp.daily()).inactivity).toEqual({ warningsDue: 0, scheduled: 0 });
    expect((await dpdp.retention.tasks({ subjectId: "u2" })).some((t) => t.reason === "inactivity")).toBe(false);
  });

  it("stops when the person comes back: after the warning, or after erasure was scheduled", async () => {
    const { dpdp, events, set, advance, flush } = setup(backend);
    expect(
      await dpdp.activity.import([
        { subjectId: "u2", lastActiveAt: "2026-06-01T00:00:00.000Z" },
        { subjectId: "u3", lastActiveAt: new Date("2026-06-01T00:00:00.000Z") },
        { subjectId: "u4", lastActiveAt: null }, // never signed in
      ]),
    ).toEqual({ imported: 2, skipped: 1 });
    set(WARN_AT);
    expect((await dpdp.inactivity.pending()).map((p) => p.subjectId)).toEqual(["u2", "u3"]);
    const [first] = await dpdp.inactivity.pending(1);
    expect((await dpdp.inactivity.pending(1, first)).map((p) => p.subjectId)).toEqual(["u3"]);
    expect(await dpdp.inactivity.markWarned(["u2", "u3"], { channel: "sms" })).toBe(2);

    // u2 signs in after the warning: the warning no longer counts and nothing is scheduled.
    advance(DAY);
    await dpdp.activity.touch("u2");
    set(PERIOD_END);
    expect((await dpdp.daily()).inactivity).toEqual({ warningsDue: 0, scheduled: 1 });
    expect(await dpdp.inactivity.status("u2")).toMatchObject({ state: "active", lastActiveAt: "2030-05-06T18:30:00.000Z" });
    expect(await dpdp.retention.tasks({ subjectId: "u2" })).toEqual([]);

    // u3's erasure was scheduled; a consent change is activity, and cancels what hasn't run.
    expect((await dpdp.retention.tasks({ subjectId: "u3", status: "pending" })).length).toBeGreaterThan(0);
    advance(HOUR);
    await dpdp.consent.grant("u3", ["order_updates"]);
    const u3 = await dpdp.retention.tasks({ subjectId: "u3" });
    expect(u3.length).toBeGreaterThan(0);
    expect(u3.every((t) => t.status === "cancelled" && t.note === "Active again")).toBe(true);
    expect(await dpdp.inactivity.status("u3")).toMatchObject({ state: "active" });
    await flush();
    expect(events.map((e) => e.name)).toEqual(["inactivity.scheduled", "inactivity.cancelled"]);
    expect((events[1]!.payload as DpdpEvents["inactivity.cancelled"]).cancelled).toHaveLength(u3.length);

    // Each next spell of inactivity starts a new period, and needs a new warning.
    set("2033-05-05T20:00:00.000Z");
    expect(await dpdp.inactivity.pending()).toMatchObject([
      { subjectId: "u2", eraseOn: "2033-05-07T20:00:00.000Z" },
      { subjectId: "u3", eraseOn: "2033-05-12T19:30:00.000Z" },
    ]);
  });

  it("counts warnings in the evidence report, with a gap when one is overdue", async () => {
    const { dpdp, set } = setup(backend);
    set("2030-05-10T00:00:00.000Z");
    await dpdp.activity.import([
      { subjectId: "u1", lastActiveAt: "2026-01-01T00:00:00.000Z" },
      { subjectId: "u2", lastActiveAt: "2026-01-01T00:00:00.000Z" },
      { subjectId: "u3", lastActiveAt: "2029-01-01T00:00:00.000Z" },
    ]);
    set("2030-05-10T00:00:00.000Z");
    await dpdp.inactivity.markWarned(["u1"]);
    let report = await dpdp.evidence();
    expect(report.inactivity).toEqual({
      class: "e-commerce",
      after: "3y",
      warnBefore: "7d",
      keep: ["account"],
      tracked: 3,
      warningsPending: 1,
      warningsOverdue: 0,
      warningsSent: 1,
      erasureScheduled: 0,
    });
    expect(report.gaps.some((g) => g.includes("inactivity"))).toBe(false);

    set("2030-05-11T19:00:00.000Z"); // less than 48 hours before u2's period ends
    report = await dpdp.evidence();
    expect(report.inactivity).toMatchObject({ warningsPending: 1, warningsOverdue: 1 });
    expect(report.gaps).toContain("1 inactivity warning(s) overdue: these people can no longer be told 48 hours before their period ends (Rule 8(2))");
    expect(formatEvidence(report)).toContain("## Erasure after inactivity (Rule 8(1)–(2), Third Schedule)");

    set("2030-05-14T00:00:00.000Z");
    await dpdp.daily();
    expect((await dpdp.evidence()).inactivity).toMatchObject({ erasureScheduled: 1, warningsSent: 1 });
  });
});

describe.each(backends)("crash recovery on $name", (backend) => {
  async function scheduled() {
    const ctx = setup(backend);
    await ctx.dpdp.activity.import([{ subjectId: "u1", lastActiveAt: "2026-06-01T00:00:00.000Z" }]);
    ctx.set(WARN_AT);
    await ctx.dpdp.inactivity.markWarned(["u1"]);
    ctx.set(PERIOD_END);
    return ctx;
  }

  it("the retention runner won't erase someone who came back, even if cancelling failed", async () => {
    const { dpdp, store, rows, advance } = await scheduled();
    expect((await dpdp.daily()).inactivity).toMatchObject({ scheduled: 1 });
    const listTasks = vi.spyOn(store as unknown as { listTasks: () => Promise<unknown> }, "listTasks").mockRejectedValueOnce(new Error("connection lost"));
    advance(HOUR);
    await expect(dpdp.activity.touch("u1")).rejects.toThrow("connection lost");
    listTasks.mockRestore();
    expect((await dpdp.retention.tasks({ subjectId: "u1", status: "pending" })).length).toBeGreaterThan(0);

    const report = await dpdp.daily();
    expect(report.retention!.done).toEqual([]);
    expect(report.retention!.cancelled!.every((t) => t.note === "Active again")).toBe(true);
    expect(rows("users").find((r) => r.id === "u1")).toMatchObject({ interests: "cricket" });
  });

  it("reclaims a person whose scheduling run died before inserting the tasks", async () => {
    const { dpdp, store, advance } = await scheduled();
    const s = (await store.getSubject("u1"))!;
    const { lastActiveAt: _, version, updatedAt: __, ...write } = s;
    const claim = { scheduledAt: PERIOD_END, basedOn: s.lastActiveAt };
    expect(await store.putSubject({ ...write, data: { inactivity: claim } }, version, PERIOD_END)).toBe(true);

    advance(10 * 60_000);
    expect((await dpdp.daily()).inactivity).toMatchObject({ scheduled: 0 }); // maybe still running
    advance(10 * 60_000);
    expect((await dpdp.daily()).inactivity).toMatchObject({ scheduled: 1 });
    expect((await dpdp.retention.tasks({ subjectId: "u1" })).length).toBeGreaterThan(0);
    expect(await dpdp.inactivity.status("u1")).toMatchObject({ state: "erasure-scheduled" });
  });
});

describe("activity", () => {
  it("writes at most once an hour per person, unless given a time", async () => {
    const store = memoryStore();
    const touch = vi.spyOn(store, "touchSubject");
    let t = at("2028-01-01T00:00:00.000Z");
    const dpdp = createDpdp({ config, store, now: () => new Date(t) });
    await dpdp.activity.touch("u1");
    await dpdp.consent.grant("u1", ["order_updates"]);
    await dpdp.rights.open("u1", "access");
    t += HOUR - 1;
    await dpdp.activity.touch("u1");
    expect(touch).toHaveBeenCalledTimes(1);
    t += 1;
    await dpdp.activity.touch("u1");
    await dpdp.activity.touch("u2", "2027-01-01T00:00:00Z");
    await dpdp.activity.touch("u2", "2026-01-01T00:00:00Z"); // never moves back
    expect(touch).toHaveBeenCalledTimes(4);
    expect((await dpdp.inactivity.status("u1"))!.lastActiveAt).toBe("2028-01-01T01:00:00.000Z");
    expect((await dpdp.inactivity.status("u2"))!.lastActiveAt).toBe("2027-01-01T00:00:00.000Z");
    await expect(dpdp.activity.touch("u1", "yesterday")).rejects.toMatchObject({ code: "invalid-input" });
    await expect(dpdp.activity.import([{ subjectId: "", lastActiveAt: "2027-01-01T00:00:00Z" }])).rejects.toMatchObject({ code: "invalid-subject" });
  });

  it("never blocks the person's own action when it can't be recorded", async () => {
    const store = memoryStore();
    store.touchSubject = async () => {
      throw new Error("relation dpdp_subjects does not exist");
    };
    const failures: string[] = [];
    const dpdp = createDpdp({ config, store, now: () => new Date("2028-01-01T00:00:00.000Z"), onActivityError: (_err, id) => void failures.push(id) });
    await dpdp.consent.grant("u1", ["order_updates"]);
    await dpdp.consent.withdraw("u1", ["order_updates"]);
    await dpdp.rights.open("u2", "erasure");
    const errors: unknown[] = [];
    expect((await handle(dpdp, { method: "GET", path: "/consents", subjectId: "u3" }, { onError: (e) => void errors.push(e) })).status).toBe(200);
    expect(failures).toEqual(["u1", "u1", "u2"]);
    expect(errors).toHaveLength(1);
    // Called directly, it throws.
    await expect(dpdp.activity.touch("u4")).rejects.toThrow("dpdp_subjects");
  });

  it("refuses times in the future, and awaits every write before an import fails", async () => {
    const store = memoryStore();
    const now = new Date("2028-01-01T00:00:00.000Z");
    const dpdp = createDpdp({ config, store, now: () => now });
    await expect(dpdp.activity.touch("u1", "2028-01-01T00:10:00Z")).rejects.toMatchObject({ code: "invalid-input" });
    await dpdp.activity.touch("u1", "2028-01-01T00:04:00Z"); // clocks drift a little
    await expect(dpdp.inactivity.markWarned(["u1"], { at: "2029-01-01T00:00:00Z" })).rejects.toMatchObject({ code: "invalid-input" });
    const rows = [
      ...Array.from({ length: 70 }, (_, i) => ({ subjectId: `p${i}`, lastActiveAt: "2027-01-01T00:00:00Z" })),
      { subjectId: "late", lastActiveAt: "2030-01-01T00:00:00Z" },
    ];
    await expect(dpdp.activity.import(rows)).rejects.toMatchObject({ code: "invalid-input" });
    expect(store.subjects.size).toBe(71); // u1 and every row before the bad one, all written
  });

  it("stops paging on a store that ignores the cursor", async () => {
    const store = memoryStore();
    const list = store.listInactive.bind(store);
    store.listInactive = ({ after: _, ...filter }) => list(filter);
    const dpdp = createDpdp({ config, store, now: () => new Date(WARN_AT) });
    await dpdp.activity.import(Array.from({ length: 1500 }, (_, i) => ({ subjectId: `p${String(i).padStart(4, "0")}`, lastActiveAt: "2027-01-01T00:00:00Z" })));
    expect((await dpdp.evidence()).inactivity).toMatchObject({ warningsPending: 1000 });
  });

  it("isn't recorded for an action that was refused", async () => {
    const { dpdp, store } = setup(backends[0]!);
    await expect(dpdp.consent.grant("stranger", ["nonsense" as "account"])).rejects.toMatchObject({ code: "unknown-purpose" });
    await expect(dpdp.consent.withdraw("u9", ["nonsense" as "account"])).rejects.toMatchObject({ code: "unknown-purpose" });
    expect(await store.getSubject("stranger")).toBeUndefined();
    expect(await store.getSubject("u9")).toBeUndefined();
  });

  it("is recorded by the person's own actions, never by guards, the access log or staff reads", async () => {
    const store = memoryStore();
    const dpdp = createDpdp({ config, store, now: () => new Date("2028-01-01T00:00:00.000Z") });
    await dpdp.consent.object("p1", ["account"]);
    await dpdp.consent.liftObjection("p2", ["account"]);
    await dpdp.consent.withdraw("p3", ["order_updates"]);
    await handle(dpdp, { method: "GET", path: "/consents", subjectId: "p4" });
    expect([...store.subjects.keys()].sort()).toEqual(["p1", "p2", "p3", "p4"]);

    await dpdp.consent.has("q1", "order_updates");
    await dpdp.consent.history("q1");
    await dpdp.access.log({ actor: "support:anita", subjectId: "q1", purpose: "account" });
    const request = await dpdp.rights.open("p1", "access");
    await handle(dpdp, { method: "GET", path: `/admin/requests/${request.id}`, actor: "support:anita" }, { admin: true });
    await handle(dpdp, { method: "GET", path: "/notice" });
    expect(store.subjects.has("q1")).toBe(false);
    expect(store.subjects.size).toBe(4);
  });
});

describe("compatibility", () => {
  const SUBJECT_METHODS = ["getSubject", "putSubject", "touchSubject", "listInactive", "listWards", "countSubjects"];

  it("an unchanged 0.6 config never reads or writes dpdp_subjects", async () => {
    const calls: string[] = [];
    const inner = memoryStore();
    const store = new Proxy(inner, {
      get(target, key, receiver) {
        const value = Reflect.get(target, key, receiver);
        if (typeof key === "string" && SUBJECT_METHODS.includes(key)) return (...args: unknown[]) => (calls.push(key), (value as Function).apply(target, args));
        return value;
      },
    });
    let t = at("2030-06-01T00:00:00.000Z");
    const dpdp = createDpdp({ config: base, store, data: memoryData(structuredClone(seed)), now: () => new Date(t) });
    await dpdp.consent.grant("u1", ["order_updates", "analytics"]);
    await dpdp.consent.withdraw("u1", ["analytics"]);
    await dpdp.consent.object("u1", ["account"]);
    await dpdp.consent.liftObjection("u1", ["account"]);
    await dpdp.activity.touch("u1");
    await dpdp.rights.open("u1", "grievance");
    await handle(dpdp, { method: "GET", path: "/consents", subjectId: "u1" });
    await handle(dpdp, { method: "POST", path: "/requests", contentType: "application/json", body: { type: "access" }, subjectId: "u1" });
    t += 400 * DAY;
    const report = await dpdp.daily();
    expect(report).not.toHaveProperty("inactivity");
    expect(report.skipped).toEqual([]);
    const evidence = await dpdp.evidence();
    expect(evidence).not.toHaveProperty("inactivity");
    await expect(dpdp.inactivity.pending()).rejects.toMatchObject({ code: "inactivity-not-configured" });
    expect(calls).toEqual([]);
    expect(inner.subjects.size).toBe(0);
  });

  it("needs a store with dpdp_subjects when the config uses it", () => {
    const { lastEvent, insert, events } = memoryStore();
    expect(() => createDpdp({ config, store: { lastEvent, insert, events } })).toThrowError(
      expect.objectContaining({ code: "store-unsupported" }) as DpdpError,
    );
  });
});

describe("audit of inactivity", () => {
  const codes = (inactivity: Record<string, unknown>) =>
    audit({ ...config, inactivity } as unknown as typeof config)
      .filter((i) => i.path.startsWith("inactivity"))
      .map((i) => [i.level, i.code, i.since]);

  it("accepts the defaults", () => {
    expect(codes({ class: "social-media", keep: ["account"] })).toEqual([]);
  });

  it("holds to the Third Schedule and Rule 8(2)", () => {
    expect(codes({ class: "marketplace", after: "4y", warnBefore: "24h", keep: ["acount"] })).toEqual([
      ["error", "invalid-inactivity-class", undefined],
      ["error", "inactivity-period-too-long", undefined],
      ["error", "inactivity-warning-too-short", undefined],
      ["error", "unknown-purpose", undefined],
    ]);
    expect(codes({ class: "online-gaming", after: "30d", warnBefore: "30d", keep: ["account"] })).toEqual([["error", "inactivity-warning-too-long", undefined]]);
    expect(codes({ class: "online-gaming", after: "three years", keep: ["account"] })).toEqual([["error", "invalid-duration", undefined]]);
  });

  it("accepts countFrom between the Rules' publication and Rule 8 coming into force", () => {
    for (const countFrom of ["2025-11-13", "2026-06-01", "2027-05-13"]) expect(codes({ class: "e-commerce", keep: ["account"], countFrom })).toEqual([]);
    for (const countFrom of ["2025-11-12", "2027-05-14", "2026-02-30", "13 May 2027", 20270513]) {
      expect(codes({ class: "e-commerce", keep: ["account"], countFrom })).toEqual([["error", "invalid-inactivity-start", undefined]]);
    }
  });

  it("warns, from 0.7, when nothing is kept, and says the class is your declaration", () => {
    const [issue] = audit({ ...config, inactivity: { class: "online-gaming", keep: [] } }).filter((i) => i.code === "inactivity-keep-empty");
    expect(issue).toMatchObject({ level: "warning", since: "0.7" });
    expect(issue!.message).toContain("fifty lakh registered users in India");
    expect(issue!.message).toContain("your own declaration");
  });
});
