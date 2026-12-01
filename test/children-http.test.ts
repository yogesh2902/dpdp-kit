// Children's data over HTTP (Section 9): a person's own age, the people a guardian chooses for, and
// what a child can't record for themselves; through the core handler and through dpdp-kit/client.
import { describe, expect, it } from "vitest";
import { createClient, DpdpClientError } from "../src/client.js";
import { createDpdp, handle, memoryStore } from "../src/index.js";
import { createHandlers } from "../src/next.js";
import { childConfig, config as adultConfig, setupChildren } from "./react-fixture.js";

const json = "application/json";

function api() {
  const { dpdp } = setupChildren();
  const call = (user: string | undefined, method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> =>
    handle(dpdp, { method, path, ...(user ? { subjectId: user } : {}), ...(body !== undefined ? { body, contentType: json } : method === "POST" ? { body: {}, contentType: json } : {}), ip: "203.0.113.7" });
  return { dpdp, call };
}

describe("children's routes", () => {
  it("a person says their age: child from nothing or from adult, adult only from nothing", async () => {
    const { dpdp, call } = api();
    expect(await call("kid", "GET", "/age")).toEqual({ status: 200, body: { needsGuardian: false } });
    expect(await call("kid", "POST", "/age", { status: "child", adultOn: "2031-04-05" })).toEqual({
      status: 200,
      body: { ageStatus: "child", adultOn: "2031-04-05", needsGuardian: true },
    });
    expect((await dpdp.guardians.status("kid")).ageBasis).toBe("self-declared");
    // A child can't make themselves an adult.
    expect(await call("kid", "POST", "/age", { status: "adult" })).toEqual({ status: 409, body: { error: "age-status-locked" } });

    expect((await call("asha", "POST", "/age", { status: "adult" })).body).toEqual({ ageStatus: "adult", needsGuardian: false });
    expect((await call("asha", "POST", "/age", { status: "child" })).body).toMatchObject({ ageStatus: "child", needsGuardian: true });

    await dpdp.guardians.setAge("ravi", { status: "guarded-adult", basis: "court-order" });
    expect(await call("ravi", "POST", "/age", { status: "adult" })).toEqual({ status: 409, body: { error: "age-status-locked" } });

    expect((await call("x", "POST", "/age", { status: "guarded-adult" })).body).toEqual({ error: "invalid-status" });
    expect((await call("x", "POST", "/age", { status: "adult", adultOn: "2031-01-01" })).body).toEqual({ error: "invalid-adultOn" });
    expect((await call("x", "POST", "/age", { status: "child", adultOn: "2020-01-01" })).body).toEqual({ error: "invalid-input" });
    expect((await call(undefined, "GET", "/age")).status).toBe(401);
  });

  it("won't let a child or guarded adult change their own record, even to an earlier adultOn", async () => {
    const { dpdp, call } = api();
    await dpdp.guardians.setAge("kid", { status: "child", adultOn: "2031-04-05", basis: "document" });
    const tomorrow = new Date(Date.now() + 2 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    expect(await call("kid", "POST", "/age", { status: "child", adultOn: tomorrow })).toEqual({ status: 409, body: { error: "age-status-locked" } });
    expect(await dpdp.guardians.status("kid")).toMatchObject({ adultOn: "2031-04-05", ageBasis: "document" });
    await dpdp.guardians.setAge("ravi", { status: "guarded-adult", basis: "court-order" });
    expect(await call("ravi", "POST", "/age", { status: "child", adultOn: tomorrow })).toEqual({ status: 409, body: { error: "age-status-locked" } });
    expect((await dpdp.guardians.status("ravi")).ageStatus).toBe("guarded-adult");
  });

  it("refuses a child's own consent, but not an exempt purpose or a withdrawal", async () => {
    const { dpdp, call } = api();
    await dpdp.guardians.setAge("kid", { status: "child", basis: "self-declared" });
    expect(await call("kid", "POST", "/consents", { purposes: ["offers"] })).toEqual({ status: 403, body: { error: "guardian-required" } });
    expect(await call("kid", "POST", "/consents", { purposes: ["analytics"] })).toEqual({ status: 403, body: { error: "child-barred" } });
    expect(await dpdp.consent.history("kid")).toEqual([]);
    expect((await call("kid", "POST", "/consents/withdraw", { purposes: ["offers"] })).status).toBe(200);
    // Adults are unaffected.
    expect((await call("asha", "POST", "/consents", { purposes: ["offers"] })).status).toBe(201);
  });

  it("a guardian lists their wards, is checked, then chooses for them", async () => {
    const { dpdp, call } = api();
    await dpdp.guardians.setAge("kid", { status: "child", adultOn: "2031-04-05", basis: "declared-by-guardian" });
    await dpdp.guardians.link("kid", "mum", { kind: "parent" });

    const before = await call("mum", "GET", "/wards");
    expect(before).toEqual({
      status: 200,
      body: { wards: [{ subjectId: "kid", ageStatus: "child", adultOn: "2031-04-05", kind: "parent", verified: false, consents: [], refused: ["analytics"] }] },
    });
    expect(await call("mum", "POST", "/wards/kid/consents", { purposes: ["offers"] })).toEqual({ status: 403, body: { error: "guardian-not-verified" } });
    expect(await call("mum", "POST", "/wards/kid/verify", { details: { token: "bad" } })).toEqual({ status: 403, body: { error: "guardian-verification-failed" } });
    const verified = await call("mum", "POST", "/wards/kid/verify", { details: { token: "ok" } });
    expect(verified.body.ward).toMatchObject({ verified: true, verifiedBy: "virtual-token" });

    expect(await call("mum", "POST", "/wards/kid/consents", { purposes: ["offers", "analytics"] })).toEqual({ status: 403, body: { error: "child-barred" } });
    const grant = await call("mum", "POST", "/wards/kid/consents", { purposes: ["offers"] });
    expect(grant.status).toBe(201);
    expect(grant.body.event.evidence).toMatchObject({ ip: "203.0.113.7", "dpdp:guardian": "mum", "dpdp:verifiedBy": "virtual-token" });
    expect((await call("mum", "GET", "/wards")).body.wards[0].consents).toEqual(["offers"]);
    expect((await call("kid", "GET", "/consents")).body.consents).toEqual(["offers"]);
    expect((await call("kid", "GET", "/age")).body).toEqual({ ageStatus: "child", adultOn: "2031-04-05", needsGuardian: true, guardian: { kind: "parent", verified: true } });

    const withdrawn = await call("mum", "POST", "/wards/kid/consents/withdraw", { purposes: ["offers"] });
    expect(withdrawn.status).toBe(200);
    expect((await call("mum", "GET", "/wards")).body.wards[0].consents).toEqual([]);
  });

  it("answers 404 for someone who isn't your ward, and leaves their record alone", async () => {
    const { dpdp, call } = api();
    await dpdp.guardians.setAge("kid", { status: "child", basis: "self-declared" });
    await dpdp.guardians.link("kid", "mum", { kind: "parent" });
    for (const [path, body] of [
      ["/wards/kid/verify", { details: { token: "ok" } }],
      ["/wards/kid/consents", { purposes: ["offers"] }],
      ["/wards/kid/consents/withdraw", { purposes: ["offers"] }],
      ["/wards/asha/consents", { purposes: ["offers"] }],
    ] as const) {
      expect(await call("stranger", "POST", path, body)).toEqual({ status: 404, body: { error: "not-a-ward" } });
    }
    expect(await call("stranger", "GET", "/wards")).toEqual({ status: 200, body: { wards: [] } });
    expect(await dpdp.consent.history("kid")).toEqual([]);
    expect((await dpdp.guardians.status("kid")).guardian?.verified).toBeUndefined();
  });

  it("doesn't exist without children in the config", async () => {
    const dpdp = createDpdp({ config: adultConfig, store: memoryStore() });
    for (const [method, path] of [["GET", "/age"], ["POST", "/age"], ["GET", "/wards"], ["POST", "/wards/kid/verify"]]) {
      expect(await handle(dpdp, { method: method!, path: path!, subjectId: "u1", body: { status: "child" }, contentType: json })).toEqual({ status: 404, body: { error: "not-found" } });
    }
    // And a child-less config records consents as before.
    expect((await handle(dpdp, { method: "POST", path: "/consents", subjectId: "u1", body: { purposes: ["offers"] }, contentType: json })).status).toBe(201);
  });
});

describe("dpdp-kit/client for children", () => {
  it("declares an age, lists wards, verifies and chooses for a ward", async () => {
    const { dpdp, as, client } = setupChildren();
    as.user = "kid";
    expect(await client.declareAge({ status: "child", adultOn: "2031-04-05" })).toEqual({ ageStatus: "child", adultOn: "2031-04-05", needsGuardian: true });
    expect(await client.age()).toMatchObject({ ageStatus: "child" });
    const refused = await client.grant(["offers"]).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(DpdpClientError);
    expect(refused).toMatchObject({ status: 403, code: "guardian-required" });

    await dpdp.guardians.link("kid", "mum", { kind: "parent" });
    as.user = "mum";
    expect((await client.wards()).map((w) => [w.subjectId, w.verified])).toEqual([["kid", false]]);
    await expect(client.verifyWard("kid", { token: "bad" })).rejects.toMatchObject({ code: "guardian-verification-failed" });
    expect(await client.verifyWard("kid", { token: "ok" })).toMatchObject({ subjectId: "kid", verified: true });
    expect((await client.grantForWard("kid", ["offers"], { language: "en" })).event).toMatchObject({ subjectId: "kid", action: "grant", language: "en" });
    expect((await client.wards())[0]?.consents).toEqual(["offers"]);
    expect(await client.withdrawForWard("kid", ["offers"])).toMatchObject({ event: { action: "withdraw" }, scheduled: expect.any(Number) });
    expect(await dpdp.consent.verify("kid")).toEqual({ ok: true, events: 2 });
  });

  it("encodes ward ids in the path", async () => {
    const seen: string[] = [];
    const client = createClient({
      base: "http://x/p",
      fetch: (async (url: string) => {
        seen.push(new URL(url).pathname);
        return Response.json({ ward: {} });
      }) as typeof fetch,
    });
    await client.verifyWard("a/b c", {});
    expect(seen).toEqual(["/p/wards/a%2Fb%20c/verify"]);
  });

  it("goes through the framework adapters too", async () => {
    const { dpdp } = setupChildren();
    const handlers = createHandlers(dpdp, { base: "/p", subject: (req) => req.headers.get("x-user") ?? undefined });
    const res = await handlers.POST(new Request("http://x/p/age", { method: "POST", headers: { "x-user": "k", "content-type": json }, body: JSON.stringify({ status: "child" }) }));
    expect(res.status).toBe(200);
    expect((await dpdp.guardians.status("k")).ageStatus).toBe("child");
    expect(childConfig.children).toEqual({});
  });
});
