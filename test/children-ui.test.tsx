// @vitest-environment jsdom
// The children's screens (Section 9), web and React Native, driven the way a person would, against
// the real HTTP API, with an axe-core check on the web ones.
import { act, cleanup, render, renderHook, screen, waitFor } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import axe from "axe-core";
import { afterEach, describe, expect, it } from "vitest";
import * as native from "../src/react-native/index.js";
import { AgeQuestion, ConsentNotice, ConsentSettings, GuardianConsent, useAge, useWards } from "../src/react/index.js";
import { adultOnFrom } from "../src/react/shared.js";
import { setupChildren } from "./react-fixture.js";

afterEach(cleanup);

async function noViolations(container: Element) {
  const results = await axe.run(container, { rules: { "color-contrast": { enabled: false } } });
  expect(results.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`)).toEqual([]);
}

/** A ward of mum's, linked; verified when asked. */
async function family(verified = false) {
  const t = setupChildren();
  await t.dpdp.guardians.setAge("kid", { status: "child", adultOn: "2031-04-05", basis: "declared-by-guardian" });
  await t.dpdp.guardians.link("kid", "mum", { kind: "parent" });
  if (verified) await t.dpdp.guardians.verify("kid", { token: "ok" });
  return t;
}

/** A verification form as an app would write it. */
const DigiLocker = ({ verify, busy }: { verify(d: Record<string, unknown>): Promise<void>; busy: boolean }) => (
  <>
    <button type="button" disabled={busy} onClick={() => verify({ token: "bad" }).catch(() => {})}>Try a bad token</button>
    <button type="button" disabled={busy} onClick={() => verify({ token: "ok" }).catch(() => {})}>Verify with DigiLocker</button>
  </>
);

describe("adultOnFrom", () => {
  it("adds 18 years, and a 29 February birthday turns 18 on 1 March", () => {
    expect(adultOnFrom("2010-04-05")).toBe("2028-04-05");
    expect(adultOnFrom("2012-02-29")).toBe("2030-03-01");
    expect(adultOnFrom("5 April 2010")).toBeUndefined();
  });
});

describe("<AgeQuestion>", () => {
  it("records an adult's answer as self-declared, with both answers alike", async () => {
    const { dpdp, as, wrapper } = setupChildren();
    as.user = "asha";
    const done: unknown[] = [];
    const { container } = render(<AgeQuestion onDone={(a) => done.push(a)} />, { wrapper });
    const yes = screen.getByRole("button", { name: "Yes, I'm 18 or over" });
    const no = screen.getByRole("button", { name: "No, I'm under 18" });
    expect(yes.className).toBe(no.className);
    await noViolations(container);
    await userEvent.click(yes);
    expect(await screen.findByText("Thanks.")).toBeTruthy();
    expect(done).toEqual([{ status: "adult" }]);
    expect(await dpdp.guardians.status("asha")).toMatchObject({ ageStatus: "adult", ageBasis: "self-declared" });
  });

  it("asks a child's date of birth and sends only the day they turn 18", async () => {
    const { dpdp, as, client, wrapper } = setupChildren();
    as.user = "kid";
    const sent: string[] = [];
    const declare = client.declareAge;
    client.declareAge = (input) => (sent.push(JSON.stringify(input)), declare(input));
    const { container } = render(<AgeQuestion />, { wrapper });
    await userEvent.click(screen.getByRole("button", { name: "No, I'm under 18" }));
    const birth = screen.getByLabelText("Your date of birth");
    expect(document.activeElement).toBe(birth); // focus follows the button that went away
    await noViolations(container);
    await userEvent.type(birth, "2012-02-29");
    await userEvent.click(screen.getByRole("button", { name: "Continue" }));
    expect(await screen.findByText("Thanks. A parent or guardian will make some choices for you.")).toBeTruthy();
    expect(sent).toEqual([JSON.stringify({ status: "child", adultOn: "2030-03-01" })]);
    expect(JSON.stringify(await dpdp.guardians.status("kid"))).not.toContain("2012");
  });

  it("won't send a child's answer without a real date of birth", async () => {
    const { dpdp, as, wrapper } = setupChildren();
    as.user = "kid";
    render(<AgeQuestion />, { wrapper });
    await userEvent.click(screen.getByRole("button", { name: "No, I'm under 18" }));
    await userEvent.click(screen.getByRole("button", { name: "Continue" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Enter your date of birth. It must be a date in the past.");
    expect(screen.getByLabelText("Your date of birth").getAttribute("aria-invalid")).toBe("true");
    expect((await dpdp.guardians.status("kid")).ageStatus).toBeUndefined();
  });

  it("tells a recorded child they can't answer that they're an adult", async () => {
    const { dpdp, as, wrapper } = setupChildren();
    await dpdp.guardians.setAge("kid", { status: "child", basis: "self-declared" });
    as.user = "kid";
    render(<AgeQuestion />, { wrapper });
    await userEvent.click(screen.getByRole("button", { name: "Yes, I'm 18 or over" }));
    expect((await screen.findByRole("alert")).textContent).toBe("A parent or guardian makes this choice for you.");
    expect((await dpdp.guardians.status("kid")).ageStatus).toBe("child");
  });
});

describe("<GuardianConsent>", () => {
  it("checks the guardian first, then shows the notice without refused purposes, and records the choice for the ward", async () => {
    const { dpdp, wrapper } = await family();
    const done: unknown[] = [];
    const { container } = render(
      <GuardianConsent ward="kid" wardName="Anu" renderVerification={(p) => <DigiLocker {...p} />} onDone={(r) => done.push(r)} />,
      { wrapper },
    );
    expect(await screen.findByRole("heading", { name: "Choices for Anu" })).toBeTruthy();
    expect(screen.getByText("Before you choose for them, we need to confirm that you're an adult.")).toBeTruthy();
    expect(container.textContent).not.toMatch(/you are their parent|you're their parent|verified parent/i);
    expect(screen.queryByRole("switch")).toBeNull();
    await noViolations(container);

    await userEvent.click(screen.getByRole("button", { name: "Try a bad token" }));
    expect((await screen.findByRole("alert")).textContent).toBe("We couldn't confirm your details. Please check them and try again.");
    await userEvent.click(screen.getByRole("button", { name: "Verify with DigiLocker" }));
    const confirmed = await screen.findByText("Your details are confirmed.");
    await waitFor(() => expect(document.activeElement).toBe(confirmed));

    const offers = await screen.findByRole("switch", { name: "Offers by SMS" });
    expect(screen.queryByRole("switch", { name: "App analytics" })).toBeNull();
    expect(container.textContent).toContain("Not available to children");
    await noViolations(container);
    await userEvent.click(offers);
    await userEvent.click(screen.getByRole("button", { name: "Accept selected" }));
    await waitFor(() => expect(done).toEqual([{ granted: ["offers"], language: "en" }]));
    expect(await dpdp.consent.check("kid", "offers")).toEqual({ allowed: true });
    expect((await dpdp.consent.history("kid"))[0]?.evidence).toMatchObject({ "dpdp:guardian": "mum" });
  });

  it("starts from the ward's consents, and turning one off withdraws it", async () => {
    const { dpdp, wrapper } = await family(true);
    await dpdp.consent.grant("kid", ["offers"], { guardian: "mum" });
    render(<GuardianConsent ward="kid" />, { wrapper });
    const offers = await screen.findByRole("switch", { name: "Offers by SMS" });
    expect(offers.getAttribute("aria-checked")).toBe("true");
    await userEvent.click(offers);
    await userEvent.click(screen.getByRole("button", { name: "Accept selected" }));
    await waitFor(async () => expect(await dpdp.consent.check("kid", "offers")).toEqual({ allowed: false, reason: "guardian-required" }));
  });

  it("\"Continue\" on the notice for existing users leaves a ward's choices as they are", async () => {
    const { dpdp, wrapper } = await family(true);
    await dpdp.consent.grant("kid", ["offers"], { guardian: "mum" });
    function ExistingUsers() {
      const { wards } = useWards();
      return wards[0] ? <ConsentNotice ward={wards[0]} kind="existing-users" /> : null;
    }
    render(<ExistingUsers />, { wrapper });
    await userEvent.click(await screen.findByRole("button", { name: "Continue" }));
    await new Promise((r) => setTimeout(r, 50));
    expect(await dpdp.consent.active("kid")).toEqual(["offers"]);
    expect((await dpdp.consent.history("kid")).map((e) => e.action)).toEqual(["grant"]);
  });

  it("says so when the person isn't a ward", async () => {
    const { wrapper } = await family();
    render(<GuardianConsent ward="someone" />, { wrapper });
    expect(await screen.findByText("Nobody is linked to you.")).toBeTruthy();
  });
});

describe("children in the hooks and settings", () => {
  it("useAge and useWards load and act", async () => {
    const { wrapper } = await family();
    const { result } = renderHook(() => ({ age: useAge(), wards: useWards() }), { wrapper });
    await waitFor(() => expect(result.current.wards.wards).toHaveLength(1));
    expect(result.current.age.data).toEqual({ needsGuardian: false });
    await act(() => result.current.wards.verify("kid", { token: "ok" }));
    await waitFor(() => expect(result.current.wards.wards[0]?.verified).toBe(true));
    await act(() => result.current.wards.grant("kid", ["offers"]));
    await waitFor(() => expect(result.current.wards.wards[0]?.consents).toEqual(["offers"]));
    await act(() => result.current.wards.withdraw("kid", ["offers"]));
    await waitFor(() => expect(result.current.wards.wards[0]?.consents).toEqual([]));
    await act(() => result.current.age.declare({ status: "adult" }));
    expect(result.current.age.data).toEqual({ ageStatus: "adult", needsGuardian: false });
  });

  it("<ConsentSettings> tells a child that a parent or guardian chooses", async () => {
    const { as, wrapper } = await family();
    as.user = "kid";
    render(<ConsentSettings />, { wrapper });
    await userEvent.click(await screen.findByRole("switch", { name: "Offers by SMS" }));
    await waitFor(() => expect(screen.getByRole("status").textContent).toBe("A parent or guardian makes this choice for you."));
  });
});

describe("dpdp-kit/react-native for children", () => {
  it("<AgeQuestion>: a child gives a birth date, only the day they turn 18 is kept", async () => {
    const { dpdp, as, wrapper } = setupChildren();
    as.user = "kid";
    render(<native.AgeQuestion />, { wrapper });
    await userEvent.click(screen.getByRole("button", { name: "No, I'm under 18" }));
    await userEvent.type(screen.getByLabelText("Your date of birth"), "2010-04-05");
    await userEvent.click(screen.getByRole("button", { name: "Continue" }));
    expect(await screen.findByText("Thanks. A parent or guardian will make some choices for you.")).toBeTruthy();
    expect(await dpdp.guardians.status("kid")).toMatchObject({ ageStatus: "child", adultOn: "2028-04-05" });
  });

  it("<AgeQuestion>: a typed date that doesn't exist isn't sent", async () => {
    const { dpdp, as, wrapper } = setupChildren();
    as.user = "kid";
    render(<native.AgeQuestion />, { wrapper });
    await userEvent.click(screen.getByRole("button", { name: "No, I'm under 18" }));
    await userEvent.type(screen.getByLabelText("Your date of birth"), "2010-02-30");
    await userEvent.click(screen.getByRole("button", { name: "Continue" }));
    expect(await screen.findByText("Enter your date of birth. It must be a date in the past.")).toBeTruthy();
    expect((await dpdp.guardians.status("kid")).ageStatus).toBeUndefined();
  });

  it("<GuardianConsent>: the check, then the choices for the ward", async () => {
    const { dpdp, wrapper } = await family();
    render(<native.GuardianConsent ward="kid" wardName="Anu" renderVerification={(p) => <DigiLocker {...p} />} />, { wrapper });
    expect(await screen.findByText("Choices for Anu")).toBeTruthy();
    expect(screen.getByText("Before you choose for them, we need to confirm that you're an adult.")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Verify with DigiLocker" }));
    const offers = await screen.findByRole("switch", { name: "Offers by SMS" });
    expect(screen.queryByRole("switch", { name: "App analytics" })).toBeNull();
    await userEvent.click(offers);
    await userEvent.click(screen.getByRole("button", { name: "Accept selected" }));
    await waitFor(async () => expect(await dpdp.consent.check("kid", "offers")).toEqual({ allowed: true }));
  });
});
