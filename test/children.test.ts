// Children's data (Section 9, Rules 10 to 12): age status, guardians and their verification, what a
// child's consent record counts, coming of age, the audit and the evidence report.
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import {
  audit,
  type ConsentStore,
  createDpdp,
  defineConfig,
  type DpdpEvents,
  formatEvidence,
  guardianOf,
  handle,
  memoryStore,
  type SubjectStore,
  type VerifyGuardianInput,
  type VerifyGuardianResult,
} from "../src/index.js";
import { type EvidenceReport, gapsOf } from "../src/evidence.js";
import { consentDeniedBody } from "../src/guard.js";
import { requireConsent } from "../src/express.js";
import { SQLITE_DDL, sqliteStore } from "../src/sqlite.js";
import { config as adultConfig } from "./fixtures/config.js";

const DAY = 24 * 60 * 60 * 1000;

const config = defineConfig({
  ...adultConfig,
  purposes: {
    account: { basis: "legitimate-use", legitimateUse: "7(a)", retain: "while-active" },
    order_updates: { basis: "consent", retain: "while-active", tracking: false },
    marketing_sms: { basis: "consent", retain: { afterWithdrawal: "0d" }, tracking: false },
    analytics: { basis: "consent", retain: { afterWithdrawal: "30d" }, tracking: "behavioural-monitoring" },
    safety_location: {
      basis: "consent",
      retain: "1d",
      tracking: "tracking",
      childExempt: { item: "B4", note: "Live location only while the SOS screen is open, kept a day" },
    },
  },
  data: {
    ...adultConfig.data,
    trips: { table: "trips", subject: "user_id", fields: { location: { category: "location", purposes: ["safety_location"] } } },
  },
  children: {},
});

const stores: Array<[string, () => ConsentStore & SubjectStore]> = [
  ["memory", () => memoryStore()],
  [
    "sqlite",
    () => {
      const db = new DatabaseSync(":memory:");
      db.exec(SQLITE_DDL);
      return sqliteStore(db);
    },
  ],
];

function setup(make: () => ConsentStore & SubjectStore, verify?: (input: VerifyGuardianInput) => VerifyGuardianResult | Promise<VerifyGuardianResult>) {
  const clock = { t: Date.parse("2027-06-01T10:00:00.000Z") };
  const store = make();
  const hook = vi.fn(verify ?? ((input: VerifyGuardianInput) => (input.details.token === "ok" ? { ok: true as const, method: "virtual-token" as const, ref: "dl-123" } : { ok: false as const, reason: "token not accepted" })));
  const dpdp = createDpdp({ config, store, now: () => new Date((clock.t += 1000)), verifyGuardian: hook });
  const events: Array<{ name: keyof DpdpEvents; payload: unknown }> = [];
  for (const name of ["guardian.linked", "guardian.verified", "subject.age-set", "subject.came-of-age"] as const) {
    dpdp.on(name, (payload) => void events.push({ name, payload }));
  }
  return { dpdp, store, clock, hook, events };
}

const settle = () => new Promise((r) => setImmediate(r));

describe.each(stores)("children's data on %s", (_name, make) => {
  it("counts only a verified guardian's consent for a child", async () => {
    const { dpdp } = setup(make);
    await dpdp.guardians.setAge("kid", { status: "child", adultOn: "2031-04-05", basis: "self-declared" });

    // The child's own grant is recorded, but doesn't count.
    await dpdp.consent.grant("kid", ["marketing_sms"]);
    expect(await dpdp.consent.check("kid", "marketing_sms")).toEqual({ allowed: false, reason: "guardian-required" });
    expect(await dpdp.consent.has("kid", "marketing_sms")).toBe(false);
    expect(await dpdp.consent.active("kid")).toEqual([]);

    // A guardian must be linked, then verified, before their grant is accepted.
    await expect(dpdp.consent.grant("kid", ["marketing_sms"], { guardian: "mum" })).rejects.toMatchObject({ code: "not-a-ward" });
    await dpdp.guardians.link("kid", "mum", { kind: "parent" });
    await expect(dpdp.consent.grant("kid", ["marketing_sms"], { guardian: "mum" })).rejects.toMatchObject({ code: "guardian-not-verified" });
    await expect(dpdp.guardians.verify("kid", { token: "bad" })).rejects.toMatchObject({ code: "guardian-verification-failed" });
    await expect(dpdp.guardians.verify("kid", { token: "ok" }, { guardian: "dad" })).rejects.toMatchObject({ code: "not-a-ward" });
    const verified = await dpdp.guardians.verify("kid", { token: "ok" }, { guardian: "mum" });
    expect(verified).toMatchObject({ ageStatus: "child", needsGuardian: true, guardian: { id: "mum", kind: "parent", verified: { method: "virtual-token", ref: "dl-123" } } });

    const event = await dpdp.consent.grant("kid", ["marketing_sms"], { guardian: "mum", evidence: { ip: "203.0.113.7" } });
    expect(event.evidence).toMatchObject({ ip: "203.0.113.7", "dpdp:guardian": "mum", "dpdp:guardianKind": "parent", "dpdp:verifiedBy": "virtual-token", "dpdp:verificationRef": "dl-123" });
    expect(guardianOf(event)).toEqual({ guardianId: "mum", kind: "parent", verifiedBy: "virtual-token", verifiedAt: verified.guardian!.verified!.at, ref: "dl-123" });
    expect(await dpdp.consent.check("kid", "marketing_sms")).toEqual({ allowed: true });
    expect(await dpdp.consent.active("kid")).toEqual(["marketing_sms"]);

    // The chain, with the guardian's keys, still verifies; an edited key doesn't.
    expect(await dpdp.consent.verify("kid")).toEqual({ ok: true, events: 2 });
    expect(guardianOf((await dpdp.consent.history("kid"))[0]!)).toBeUndefined();

    // A withdrawal counts whoever makes it.
    await dpdp.consent.withdraw("kid", ["marketing_sms"]);
    expect(await dpdp.consent.check("kid", "marketing_sms")).toEqual({ allowed: false, reason: "guardian-required" });
  });

  it("records every verification attempt, with the method and never the details", async () => {
    const { dpdp, store, hook } = setup(make);
    await dpdp.guardians.setAge("kid", { status: "child", basis: "declared-by-guardian" });
    await dpdp.guardians.link("kid", "mum", { kind: "parent" });
    await expect(dpdp.guardians.verify("kid", { token: "bad", aadhaar: "1234" })).rejects.toThrow(/token not accepted/);
    await dpdp.guardians.verify("kid", { token: "ok" });
    expect(hook).toHaveBeenCalledWith({ wardId: "kid", ageStatus: "child", guardianId: "mum", kind: "parent", details: { token: "bad", aadhaar: "1234" } });
    const row = await store.getSubject("kid");
    const history = (row!.data.history as Array<Record<string, unknown>>).filter((e) => e.event === "verification");
    expect(history).toEqual([
      { at: expect.any(String), event: "verification", guardianId: "mum", ok: false, reason: "token not accepted" },
      { at: expect.any(String), event: "verification", guardianId: "mum", ok: true, method: "virtual-token", ref: "dl-123" },
    ]);
    expect(JSON.stringify(row)).not.toContain("1234");

    // A hook that throws is recorded too, then the error reaches the caller.
    hook.mockImplementationOnce(() => {
      throw new Error("DigiLocker down");
    });
    await expect(dpdp.guardians.verify("kid", {})).rejects.toThrow("DigiLocker down");
    expect(((await store.getSubject("kid"))!.data.history as Array<Record<string, unknown>>).at(-1)).toMatchObject({ ok: false, reason: "error" });
    // The earlier successful check still stands.
    expect((await dpdp.guardians.status("kid")).guardian?.verified?.method).toBe("virtual-token");

    // A hook returning a method that doesn't fit the guardian is a mistake in the app.
    hook.mockImplementationOnce(() => ({ ok: true, method: "court-order" }));
    await expect(dpdp.guardians.verify("kid", {})).rejects.toMatchObject({ code: "invalid-input" });
  });

  it("refuses tracking for children, even with a guardian's consent, but not an exempt purpose", async () => {
    const { dpdp } = setup(make);
    await dpdp.guardians.setAge("kid", { status: "child", adultOn: "2031-04-05", basis: "date-of-birth" });
    await dpdp.guardians.link("kid", "mum", { kind: "parent" });
    await dpdp.guardians.verify("kid", { token: "ok" });
    await dpdp.consent.grant("kid", ["analytics"], { guardian: "mum" });
    expect(await dpdp.consent.check("kid", "analytics")).toEqual({ allowed: false, reason: "child-barred" });
    expect(await dpdp.consent.active("kid")).toEqual([]);

    // B4 (real-time location for safety) is exempt: the usual rules apply, so the child's own grant counts.
    await dpdp.consent.grant("kid", ["safety_location"]);
    expect(await dpdp.consent.check("kid", "safety_location")).toEqual({ allowed: true });
    expect(await dpdp.consent.active("kid")).toEqual(["safety_location"]);

    // Legitimate uses are unchanged (the audit warns about them instead).
    expect(await dpdp.consent.check("kid", "account")).toEqual({ allowed: true });
    await dpdp.consent.object("kid", ["account"]);
    expect(await dpdp.consent.check("kid", "account")).toEqual({ allowed: false, reason: "objected" });

    // Adults and people with no age recorded aren't affected.
    await dpdp.consent.grant("adult", ["analytics"]);
    expect(await dpdp.consent.check("adult", "analytics")).toEqual({ allowed: true });
    expect(await dpdp.consent.check("adult", "marketing_sms")).toEqual({ allowed: false, reason: "not-granted" });
  });

  it("locks a child's status until adultOn, then reports their coming of age once", async () => {
    const { dpdp, clock, events } = setup(make);
    await dpdp.guardians.setAge("kid", { status: "child", adultOn: "2027-06-03", basis: "date-of-birth" });
    await dpdp.guardians.link("kid", "mum", { kind: "parent" });
    await dpdp.guardians.verify("kid", { token: "ok" });
    await dpdp.consent.grant("kid", ["marketing_sms"], { guardian: "mum" });
    expect((await dpdp.guardians.wards("mum")).map((w) => w.subjectId)).toEqual(["kid"]);

    await expect(dpdp.guardians.setAge("kid", { status: "adult", basis: "self-declared" })).rejects.toMatchObject({ code: "age-status-locked" });
    await expect(dpdp.guardians.setAge("kid", { status: "child", adultOn: "2027-06-01", basis: "self-declared" })).rejects.toMatchObject({ code: "invalid-input" });
    // Becoming a child, or staying one longer, needs no override.
    await dpdp.guardians.setAge("adult", { status: "adult", basis: "self-declared" });
    await dpdp.guardians.setAge("adult", { status: "child", basis: "self-declared" });

    expect((await dpdp.daily()).children).toEqual({ cameOfAge: [] });
    clock.t = Date.parse("2027-06-03T00:00:00.000Z");
    expect((await dpdp.daily()).children).toEqual({ cameOfAge: ["kid"] });
    expect((await dpdp.daily()).children).toEqual({ cameOfAge: [] });

    expect(await dpdp.guardians.status("kid")).toEqual({ subjectId: "kid", ageStatus: "adult", ageBasis: "came-of-age", needsGuardian: false });
    expect(await dpdp.guardians.wards("mum")).toEqual([]);
    // The guardian's grant stays valid, and their own choices now count.
    expect(await dpdp.consent.check("kid", "marketing_sms")).toEqual({ allowed: true });
    await dpdp.consent.grant("kid", ["analytics"]);
    expect(await dpdp.consent.check("kid", "analytics")).toEqual({ allowed: true });
    await expect(dpdp.consent.grant("kid", ["order_updates"], { guardian: "mum" })).rejects.toMatchObject({ code: "not-a-ward" });

    await settle();
    expect(events.filter((e) => e.name === "subject.came-of-age")).toEqual([
      { name: "subject.came-of-age", payload: { subject: { subjectId: "kid", ageStatus: "adult", ageBasis: "came-of-age", needsGuardian: false }, guardianId: "mum" } },
    ]);
    expect(events.map((e) => e.name)).toEqual(
      expect.arrayContaining(["subject.age-set", "guardian.linked", "guardian.verified", "subject.came-of-age"]),
    );
  });

  it("lets an override record an adult early, and keeps why", async () => {
    const { dpdp, store } = setup(make);
    await dpdp.guardians.setAge("kid", { status: "child", adultOn: "2031-04-05", basis: "self-declared" });
    await dpdp.guardians.link("kid", "mum", { kind: "parent" });
    const status = await dpdp.guardians.setAge("kid", { status: "adult", basis: "document", override: "Passport shows 1990, support:anita" });
    expect(status).toEqual({ subjectId: "kid", ageStatus: "adult", ageBasis: "document", needsGuardian: false });
    expect((await store.getSubject("kid"))!.data.age).toMatchObject({ basis: "document", override: "Passport shows 1990, support:anita" });
    expect(await dpdp.guardians.wards("mum")).toEqual([]);
  });

  it("needs override for anything that lets a ward consent for themselves sooner", async () => {
    const { dpdp } = setup(make);
    await dpdp.guardians.setAge("kid", { status: "child", adultOn: "2031-04-05", basis: "document" });
    // An earlier adultOn, or no adultOn becoming one, is an early release.
    await expect(dpdp.guardians.setAge("kid", { status: "child", adultOn: "2027-06-02", basis: "self-declared" })).rejects.toMatchObject({ code: "age-status-locked" });
    await dpdp.guardians.setAge("kid", { status: "child", adultOn: "2031-05-01", basis: "document" }); // later is fine
    await dpdp.guardians.setAge("ravi", { status: "guarded-adult", basis: "court-order" });
    await expect(dpdp.guardians.setAge("ravi", { status: "child", adultOn: "2027-06-02", basis: "self-declared" })).rejects.toMatchObject({ code: "age-status-locked" });
    await dpdp.guardians.setAge("ravi", { status: "child", adultOn: "2027-06-02", basis: "document", override: "Recorded wrongly at sign-up" });
    expect((await dpdp.guardians.status("ravi")).ageStatus).toBe("child");
  });

  it("counts only the current verified guardian's grants, and a new guardian starts again", async () => {
    const { dpdp } = setup(make);
    await dpdp.guardians.setAge("kid", { status: "child", adultOn: "2031-04-05", basis: "document" });
    await dpdp.guardians.link("kid", "mum", { kind: "parent" });
    await dpdp.guardians.verify("kid", { token: "ok" });
    await dpdp.consent.grant("kid", ["marketing_sms"], { guardian: "mum" });
    expect(await dpdp.consent.check("kid", "marketing_sms")).toEqual({ allowed: true });

    await dpdp.guardians.link("kid", "dad", { kind: "parent" });
    expect(await dpdp.consent.check("kid", "marketing_sms")).toEqual({ allowed: false, reason: "guardian-required" });
    expect(await dpdp.consent.active("kid")).toEqual([]);
    await dpdp.guardians.verify("kid", { token: "ok" });
    expect(await dpdp.consent.check("kid", "marketing_sms")).toEqual({ allowed: false, reason: "guardian-required" });
    await dpdp.consent.grant("kid", ["marketing_sms"], { guardian: "dad" });
    expect(await dpdp.consent.check("kid", "marketing_sms")).toEqual({ allowed: true });
  });

  it("drops a guardian link when a child is recorded as a guarded adult, or the other way", async () => {
    const { dpdp, hook } = setup(make);
    await dpdp.guardians.setAge("kid", { status: "child", adultOn: "2031-04-05", basis: "document" });
    await dpdp.guardians.link("kid", "mum", { kind: "parent" });
    await dpdp.guardians.verify("kid", { token: "ok" });
    await dpdp.guardians.setAge("kid", { status: "guarded-adult", basis: "court-order" });
    expect((await dpdp.guardians.status("kid")).guardian).toBeUndefined();
    await expect(dpdp.consent.grant("kid", ["order_updates"], { guardian: "mum" })).rejects.toMatchObject({ code: "not-a-ward" });
    await dpdp.guardians.link("kid", "mum", { kind: "lawful-guardian" });
    hook.mockImplementationOnce(() => ({ ok: true, method: "court-order", ref: "GO/1" }));
    await dpdp.guardians.verify("kid", {});
    await dpdp.consent.grant("kid", ["order_updates"], { guardian: "mum" });
    expect(await dpdp.consent.check("kid", "order_updates")).toEqual({ allowed: true });
  });

  it("applies Section 9(3) and the Fourth Schedule to children, not to guarded adults", async () => {
    const { dpdp, hook } = setup(make);
    await dpdp.guardians.setAge("ravi", { status: "guarded-adult", basis: "court-order" });
    // Exempt for a child (B4), but a guarded adult's own consent still doesn't count (Section 9(1)).
    await dpdp.consent.grant("ravi", ["safety_location", "analytics"]);
    expect(await dpdp.consent.check("ravi", "safety_location")).toEqual({ allowed: false, reason: "guardian-required" });
    // Tracking isn't barred for them: their lawful guardian can agree to it.
    expect(await dpdp.consent.check("ravi", "analytics")).toEqual({ allowed: false, reason: "guardian-required" });
    await dpdp.guardians.link("ravi", "uncle", { kind: "lawful-guardian" });
    hook.mockImplementationOnce(() => ({ ok: true, method: "rpwd-s15" }));
    await dpdp.guardians.verify("ravi", {});
    await dpdp.consent.grant("ravi", ["safety_location", "analytics"], { guardian: "uncle" });
    expect(await dpdp.consent.check("ravi", "safety_location")).toEqual({ allowed: true });
    expect(await dpdp.consent.check("ravi", "analytics")).toEqual({ allowed: true });
  });

  it("lets only the guardian lift an objection made for a ward", async () => {
    const { dpdp } = setup(make);
    await dpdp.guardians.setAge("kid", { status: "child", adultOn: "2031-04-05", basis: "document" });
    await dpdp.guardians.link("kid", "mum", { kind: "parent" });
    await dpdp.guardians.verify("kid", { token: "ok" });
    await dpdp.consent.object("kid", ["account"], { guardian: "mum" });
    expect(await dpdp.consent.check("kid", "account")).toEqual({ allowed: false, reason: "objected" });
    await expect(dpdp.consent.liftObjection("kid", ["account"])).rejects.toMatchObject({ code: "guardian-required" });
    expect(await dpdp.consent.check("kid", "account")).toEqual({ allowed: false, reason: "objected" });
    await dpdp.consent.liftObjection("kid", ["account"], { guardian: "mum" });
    expect(await dpdp.consent.check("kid", "account")).toEqual({ allowed: true });
  });

  it("won't take consent from a guardian now recorded as needing a guardian", async () => {
    const { dpdp } = setup(make);
    await dpdp.guardians.setAge("kid", { status: "child", adultOn: "2031-04-05", basis: "document" });
    await dpdp.guardians.link("kid", "mum", { kind: "parent" });
    await dpdp.guardians.verify("kid", { token: "ok" });
    await dpdp.guardians.setAge("mum", { status: "child", adultOn: "2028-01-01", basis: "self-declared" });
    await expect(dpdp.consent.grant("kid", ["marketing_sms"], { guardian: "mum" })).rejects.toMatchObject({ code: "guardian-not-verified" });
  });

  it("says so when the guardian changed during the check", async () => {
    const { dpdp, hook } = setup(make);
    await dpdp.guardians.setAge("kid", { status: "child", adultOn: "2031-04-05", basis: "document" });
    await dpdp.guardians.link("kid", "mum", { kind: "parent" });
    hook.mockImplementationOnce(async () => {
      await dpdp.guardians.link("kid", "dad", { kind: "parent" });
      return { ok: true, method: "virtual-token" };
    });
    await expect(dpdp.guardians.verify("kid", { token: "ok" })).rejects.toMatchObject({ code: "write-conflict" });
    expect((await dpdp.guardians.status("kid")).guardian).toMatchObject({ id: "dad" });
    expect((await dpdp.guardians.status("kid")).guardian?.verified).toBeUndefined();
  });

  it("follows Rule 11 for a person with disability: a lawful guardian, checked by appointment, never coming of age", async () => {
    const { dpdp, clock, hook } = setup(make);
    await dpdp.guardians.setAge("ravi", { status: "guarded-adult", basis: "court-order" });
    await expect(dpdp.guardians.link("ravi", "uncle", { kind: "parent" })).rejects.toMatchObject({ code: "invalid-input" });
    await dpdp.guardians.link("ravi", "uncle", { kind: "lawful-guardian" });
    // A Rule 10 check isn't enough here.
    await expect(dpdp.guardians.verify("ravi", { token: "ok" })).rejects.toMatchObject({ code: "invalid-input" });
    hook.mockImplementationOnce(() => ({ ok: true, method: "rpwd-s15", ref: "DA/2027/118" }));
    await dpdp.guardians.verify("ravi", { order: "DA/2027/118" });
    await dpdp.consent.grant("ravi", ["order_updates"], { guardian: "uncle" });
    expect(await dpdp.consent.check("ravi", "order_updates")).toEqual({ allowed: true });
    clock.t += 20 * 365 * DAY;
    expect((await dpdp.daily()).children).toEqual({ cameOfAge: [] });
    expect((await dpdp.guardians.status("ravi")).needsGuardian).toBe(true);
  });

  it("checks its inputs", async () => {
    const { dpdp } = setup(make);
    await expect(dpdp.guardians.link("kid", "mum", { kind: "parent" })).rejects.toMatchObject({ code: "invalid-input" });
    // @ts-expect-error wrong status
    await expect(dpdp.guardians.setAge("kid", { status: "teen", basis: "x" })).rejects.toMatchObject({ code: "invalid-input" });
    await expect(dpdp.guardians.setAge("kid", { status: "adult", adultOn: "2031-01-01", basis: "x" })).rejects.toMatchObject({ code: "invalid-input" });
    await expect(dpdp.guardians.setAge("kid", { status: "child", adultOn: "2031-02-30", basis: "x" })).rejects.toMatchObject({ code: "invalid-input" });
    await expect(dpdp.guardians.setAge("kid", { status: "child", basis: " " })).rejects.toMatchObject({ code: "invalid-input" });
    await expect(dpdp.guardians.setAge("kid", { status: "child", adultOn: "2027-06-01", basis: "x" })).rejects.toMatchObject({ code: "invalid-input" });
    await dpdp.guardians.setAge("kid", { status: "child", basis: "self-declared" });
    await dpdp.guardians.setAge("kid2", { status: "child", basis: "self-declared" });
    await expect(dpdp.guardians.link("kid", "kid", { kind: "parent" })).rejects.toMatchObject({ code: "invalid-input" });
    await expect(dpdp.guardians.link("kid", "kid2", { kind: "parent" })).rejects.toMatchObject({ code: "invalid-input" });
    await expect(dpdp.guardians.verify("kid", {})).rejects.toMatchObject({ code: "not-a-ward" });
  });
});

describe("children's data", () => {
  it("rejects evidence keys dpdp-kit reserves, so a guardian's grant can't be forged", async () => {
    const { dpdp } = setup(() => memoryStore());
    await expect(dpdp.consent.grant("u1", ["marketing_sms"], { evidence: { "dpdp:guardian": "mum" } })).rejects.toMatchObject({ code: "reserved-evidence-key" });
    await expect(dpdp.consent.object("u1", ["account"], { evidence: { "dpdp:x": "1" } })).rejects.toMatchObject({ code: "reserved-evidence-key" });
    // The same check without children configured.
    const plain = createDpdp({ config: adultConfig, store: memoryStore() });
    await expect(plain.consent.grant("u1", ["marketing_sms"], { evidence: { "dpdp:verifiedBy": "virtual-token" } })).rejects.toMatchObject({ code: "reserved-evidence-key" });
    await expect(plain.consent.grant("u1", ["marketing_sms"], { guardian: "mum" })).rejects.toMatchObject({ code: "invalid-input" });
  });

  it("finds an edited guardian key when verifying the chain", async () => {
    const store = memoryStore();
    const { dpdp } = setup(() => store);
    await dpdp.guardians.setAge("kid", { status: "child", basis: "self-declared" });
    await dpdp.guardians.link("kid", "mum", { kind: "parent" });
    await dpdp.guardians.verify("kid", { token: "ok" });
    await dpdp.consent.grant("kid", ["marketing_sms"], { guardian: "mum" });
    store.all.get("kid")![0]!.evidence!["dpdp:guardian"] = "someone-else";
    expect(await dpdp.consent.verify("kid")).toMatchObject({ ok: false, reason: "hash-mismatch", brokenAt: 1 });
  });

  it("leaves a config without children as it was: no reads of dpdp_subjects", async () => {
    const store = memoryStore();
    const spied = ["getSubject", "putSubject", "touchSubject", "listInactive", "listWards", "listComingOfAge", "countSubjects", "countAgeBases", "countVerifiedGuardians"] as const;
    const spies = spied.map((m) => vi.spyOn(store, m));
    const dpdp = createDpdp({ config: adultConfig, store });
    await dpdp.consent.grant("u1", ["marketing_sms", "analytics"]);
    await dpdp.consent.check("u1", "marketing_sms");
    await dpdp.consent.has("u1", "account");
    await dpdp.consent.active("u1");
    await dpdp.consent.withdraw("u1", ["analytics"]);
    await dpdp.consent.object("u1", ["account"]);
    const report = await dpdp.daily();
    expect(report.children).toBeUndefined();
    expect((await dpdp.evidence()).children).toBeUndefined();
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    await expect(dpdp.guardians.status("u1")).rejects.toMatchObject({ code: "invalid-config" });
  });

  it("reads a person's row only for purposes Section 9 changes", async () => {
    const store = memoryStore();
    const get = vi.spyOn(store, "getSubject");
    const dpdp = createDpdp({ config, store });
    await dpdp.consent.check("u1", "account");
    expect(get).not.toHaveBeenCalled();
    // Exempt for children, but a guarded adult's guardian still consents to it (Rule 12 is about children).
    await dpdp.consent.check("u1", "safety_location");
    expect(get).toHaveBeenCalledTimes(1);
    await dpdp.consent.check("u1", "marketing_sms");
    expect(get).toHaveBeenCalledTimes(2);
  });

  it("needs a store that keeps dpdp_subjects", () => {
    const { lastEvent, insert, events } = memoryStore();
    expect(() => createDpdp({ config, store: { lastEvent, insert, events } })).toThrow(expect.objectContaining({ code: "store-unsupported" }));
  });

  it("needs the verifyGuardian hook to verify", async () => {
    const dpdp = createDpdp({ config, store: memoryStore() });
    await dpdp.guardians.setAge("kid", { status: "child", basis: "self-declared" });
    await dpdp.guardians.link("kid", "mum", { kind: "parent" });
    await expect(dpdp.guardians.verify("kid", {})).rejects.toMatchObject({ code: "invalid-config" });
  });

  it("guards answer with the real reason", async () => {
    const { dpdp } = setup(() => memoryStore());
    await dpdp.guardians.setAge("kid", { status: "child", basis: "self-declared" });
    const send = async (purpose: "marketing_sms" | "analytics") => {
      let sent: { status?: number; body?: unknown } = {};
      const res = { status: (status: number) => ({ json: (body: unknown) => (sent = { status, body }) }) };
      await new Promise<void>((resolve, reject) => {
        requireConsent(dpdp, purpose, { subject: () => "kid" })({}, res, (err) => (err ? reject(err) : resolve()));
        setTimeout(resolve, 20);
      });
      return sent;
    };
    expect(await send("marketing_sms")).toEqual({ status: 403, body: { error: "consent_required", purpose: "marketing_sms", reason: "guardian-required", message: expect.stringMatching(/parent or guardian/) } });
    expect(await send("analytics")).toMatchObject({ status: 403, body: { reason: "child-barred" } });
    expect(consentDeniedBody(dpdp, "marketing_sms", "not-granted")).not.toHaveProperty("reason");
  });

  it("puts children in the evidence report: counts, self-declared adults, verifications by method, and the checklist", async () => {
    const { dpdp, hook } = setup(() => memoryStore());
    await dpdp.guardians.setAge("a1", { status: "adult", basis: "self-declared" });
    await dpdp.guardians.setAge("a2", { status: "adult", basis: "document" });
    await dpdp.guardians.setAge("kid", { status: "child", basis: "self-declared" });
    await dpdp.guardians.link("kid", "a1", { kind: "parent" });
    await dpdp.guardians.verify("kid", { token: "ok" });
    await dpdp.guardians.setAge("kid2", { status: "child", basis: "self-declared" });
    await dpdp.guardians.link("kid2", "a2", { kind: "parent" });
    hook.mockImplementationOnce(() => ({ ok: true, method: "held-records" }));
    await dpdp.guardians.verify("kid2", {});
    const report = await dpdp.evidence();
    expect(report.children).toMatchObject({
      exemptions: [{ purpose: "safety_location", item: "B4", note: expect.any(String) }],
      barred: [{ purpose: "analytics", tracking: "behavioural-monitoring" }],
      people: { adult: 2, child: 2, guardedAdult: 0, unknown: 0, selfDeclaredAdults: 1, verifiedGuardians: { "held-records": 1, "virtual-token": 1 } },
    });
    const text = formatEvidence(report);
    expect(text).toContain("## Children (Section 9, Rules 10 to 12)");
    expect(text).toContain("adult 2 (of which self-declared 1)");
    expect(text).toContain("Section 9(2)");
    expect(text).toContain("doesn't show they are the child's parent");
  });

  it("lists people with no age status recorded under what needs attention", () => {
    const report = { audit: [], safeguards: [], children: { exemptions: [], barred: [], checklist: [], people: { adult: 3, child: 1, guardedAdult: 0, unknown: 2, selfDeclaredAdults: 0, bases: [], verifiedGuardians: {} } } };
    const gaps = gapsOf(report as unknown as EvidenceReport);
    expect(gaps).toHaveLength(1);
    expect(gaps[0]).toMatch(/^2 person\(s\) with no age status recorded, so they are treated as adults/);
    report.children.people.unknown = 0;
    expect(gapsOf(report as unknown as EvidenceReport)).toEqual([]);
  });
});

describe("children with inactivity erasure: the guardian", () => {
  const both = defineConfig({ ...config, inactivity: { class: "e-commerce", keep: ["account"] } });
  it("is the one warned, and checking them or listing wards counts as the ward approaching you", async () => {
    let t = Date.parse("2026-12-01T00:00:00.000Z");
    const store = memoryStore();
    const verifyGuardian = () => ({ ok: true as const, method: "virtual-token" as const });
    const dpdp = createDpdp({ config: both, store, now: () => new Date(t), verifyGuardian });
    await dpdp.guardians.setAge("kid", { status: "child", adultOn: "2040-01-01", basis: "document" });
    await dpdp.guardians.link("kid", "mum", { kind: "parent" });
    await dpdp.guardians.verify("kid", {});
    expect((await store.getSubject("kid"))?.lastActiveAt).toBe("2026-12-01T00:00:00.000Z");

    t = Date.parse("2030-05-05T18:30:00.000Z");
    const [due] = await dpdp.inactivity.pending();
    expect(due).toMatchObject({ subjectId: "kid", sendTo: "mum" });

    t += 60 * 60 * 1000;
    const res = await handle(dpdp, { method: "GET", path: "/wards", subjectId: "mum" });
    expect(res.status).toBe(200);
    expect((await store.getSubject("kid"))?.lastActiveAt).toBe(new Date(t).toISOString());
    expect(await dpdp.inactivity.pending()).toEqual([]);
  });
});

describe("children with inactivity erasure", () => {
  it("records activity for the ward and the guardian, and never lets a failed touch block a guardian's choice", async () => {
    const store = memoryStore();
    const errors: string[] = [];
    let t = Date.parse("2027-06-01T10:00:00.000Z");
    const dpdp = createDpdp({
      config: { ...config, inactivity: { class: "e-commerce", keep: ["account"] } },
      store,
      now: () => new Date((t += 1000)),
      verifyGuardian: () => ({ ok: true, method: "held-records" }),
      onActivityError: (_err, subjectId) => void errors.push(subjectId),
    });
    await dpdp.guardians.setAge("kid", { status: "child", basis: "self-declared" });
    await dpdp.guardians.link("kid", "mum", { kind: "parent" });
    await dpdp.guardians.verify("kid", {});
    await dpdp.consent.grant("kid", ["marketing_sms"], { guardian: "mum" });
    expect((await store.getSubject("kid"))?.lastActiveAt).toBeDefined();
    expect((await store.getSubject("mum"))?.lastActiveAt).toBeDefined();
    // The guardian's link and check survive the touches.
    expect((await dpdp.guardians.status("kid")).guardian?.verified?.method).toBe("held-records");

    const touch = vi.spyOn(store, "touchSubject").mockRejectedValue(new Error("db down"));
    t += 2 * 60 * 60 * 1000; // past the hourly throttle
    const { event } = await dpdp.consent.withdraw("kid", ["marketing_sms"], { guardian: "mum" });
    expect(event.evidence?.["dpdp:guardian"]).toBe("mum");
    expect(errors.sort()).toEqual(["kid", "mum"]);
    touch.mockRestore();
  });
});

describe("children in the audit", () => {
  const codes = (c: Parameters<typeof audit>[0]) => audit(c).map((i) => `${i.level}:${i.code}:${i.path}`);

  it("asks for a children block when a field can tell a person's age", () => {
    const withDob = {
      ...adultConfig,
      data: { ...adultConfig.data, profiles: { table: "profiles", subject: "user_id", fields: { date_of_birth: { category: "identity", purposes: ["account"] } } } },
    };
    expect(codes(withDob)).toContain("warning:children-config-missing:children");
    expect(audit(withDob).find((i) => i.code === "children-config-missing")?.since).toBe("0.7");
    const users = adultConfig.data.users!;
    const signal = { ...adultConfig, data: { ...adultConfig.data, users: { ...users, fields: { ...users.fields, born: { category: "identity", purposes: ["account"], childSignal: true } } } } };
    expect(codes(signal)).toContain("warning:children-config-missing:children");
    expect(codes(adultConfig).filter((c) => c.includes("child"))).toEqual([]);
  });

  it("warns about undeclared tracking, legitimate uses and missing notes; fails on wrong exemptions", () => {
    const c = {
      ...adultConfig,
      purposes: {
        ...adultConfig.purposes,
        school: { basis: "consent" as const, retain: "1y" as const, tracking: "tracking" as const, childExempt: { item: "A3" as const, note: "" } },
        bad: { basis: "consent" as const, retain: "1y" as const, childExempt: { item: "C9" as never, note: "x" } },
        wrong: { basis: "consent" as const, retain: "1y" as const, tracking: "spying" as never },
      },
      children: {},
    };
    const found = codes(c);
    expect(found).toEqual(
      expect.arrayContaining([
        "warning:child-tracking-undeclared:purposes.marketing_sms.tracking",
        "warning:child-tracking-undeclared:purposes.analytics.tracking",
        "warning:child-legitimate-use:purposes.account",
        "error:child-exemption-class-mismatch:purposes.school.childExempt.item",
        "warning:child-exemption-note-missing:purposes.school.childExempt.note",
        "error:invalid-child-exemption:purposes.bad.childExempt.item",
        "error:invalid-tracking:purposes.wrong.tracking",
      ]),
    );
    expect(found).not.toContain("warning:child-tracking-undeclared:purposes.order_updates.tracking");
    expect(codes({ ...c, children: { partA: "A3" } })).not.toContain("error:child-exemption-class-mismatch:purposes.school.childExempt.item");
    expect(codes({ ...c, children: { partA: "Z1" as never } })).toContain("error:invalid-child-exemption:children.partA");
  });

  it("accepts the test config", () => {
    expect(audit(config).filter((i) => i.level === "error")).toEqual([]);
    expect(codes(config).filter((x) => x.includes("child"))).toEqual(["warning:child-legitimate-use:purposes.account"]);
  });
});

describe("a service for adults only", () => {
  const codes = (c: Parameters<typeof audit>[0]) => audit(c).map((i) => `${i.level}:${i.code}:${i.path}`);
  const withDob = {
    ...adultConfig,
    data: { ...adultConfig.data, profiles: { table: "profiles", subject: "user_id", fields: { date_of_birth: { category: "identity", purposes: ["account"] } } } },
  };
  const note = "Date of birth asked at sign-up; anyone under 18 can't create an account, and what they entered isn't kept";
  const adultsOnly: typeof adultConfig = { ...adultConfig, data: withDob.data as typeof adultConfig.data, adultsOnly: { note } };

  it("clears the children warning, and asks how children are refused", () => {
    expect(codes(withDob)).toContain("warning:children-config-missing:children");
    expect(audit(withDob).find((i) => i.code === "children-config-missing")?.message).toContain("adultsOnly");
    expect(codes(adultsOnly).filter((c) => c.includes("child") || c.includes("adults"))).toEqual([]);
    expect(codes({ ...withDob, adultsOnly: { note: " " } })).toContain("error:adults-only-note-missing:adultsOnly.note");
    expect(codes({ ...withDob, adultsOnly: {} as never })).toContain("error:adults-only-note-missing:adultsOnly.note");
  });

  it("can't be set with children", () => {
    expect(codes({ ...adultsOnly, children: {} })).toContain("error:children-adults-only-conflict:adultsOnly");
    expect(() => createDpdp({ config: { ...adultsOnly, children: {} }, store: memoryStore() })).toThrow(expect.objectContaining({ code: "invalid-config" }));
  });

  it("refuses to record a child or a guardian's consent, and reads no dpdp_subjects", async () => {
    const store = memoryStore();
    const get = vi.spyOn(store, "getSubject");
    const put = vi.spyOn(store, "putSubject");
    const dpdp = createDpdp({ config: adultsOnly, store });
    await dpdp.consent.grant("u1", ["marketing_sms"]);
    expect(await dpdp.consent.has("u1", "marketing_sms")).toBe(true);
    await expect(dpdp.consent.grant("kid", ["marketing_sms"], { guardian: "mum" })).rejects.toMatchObject({ code: "adults-only", message: expect.stringContaining("refuses anyone under 18") });
    await expect(dpdp.guardians.setAge("kid", { status: "child", adultOn: "2031-04-05", basis: "date-of-birth" })).rejects.toMatchObject({ code: "adults-only" });
    await expect(dpdp.guardians.link("kid", "mum", { kind: "parent" })).rejects.toMatchObject({ code: "adults-only" });
    expect(await store.events("kid")).toEqual([]);
    expect(get).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
  });

  it("works on a store without dpdp_subjects", async () => {
    const { lastEvent, insert, events } = memoryStore();
    const dpdp = createDpdp({ config: adultsOnly, store: { lastEvent, insert, events } });
    await dpdp.consent.grant("u1", ["marketing_sms"]);
    await expect(dpdp.guardians.setAge("kid", { status: "child", basis: "date-of-birth" })).rejects.toMatchObject({ code: "adults-only" });
  });

  it("says in the evidence report that the service refuses children, and how", async () => {
    const dpdp = createDpdp({ config: adultsOnly, store: memoryStore() });
    const report = await dpdp.evidence();
    expect(report.children).toBeUndefined();
    expect(report.adultsOnly).toEqual({ note, checklist: [expect.stringContaining("doesn't check ages"), expect.stringContaining("item B6")] });
    const text = formatEvidence(report);
    expect(text).toContain("## Children (Section 9)");
    expect(text).toContain("refuses anyone under 18 (a child, Section 2(f))");
    expect(text).toContain(`How children are refused: ${note}`);
    expect(text).toContain("only to the extent necessary");
    expect(text).not.toContain("Rules 10 to 12");
  });
});
