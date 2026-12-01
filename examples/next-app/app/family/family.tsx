"use client";
// The parent's side of Section 9, from dpdp-kit/react: useWards() lists the children linked to them,
// and <GuardianConsent> asks for the check first, then shows the consent notice for the child, with
// targeted offers left out. The check confirms the parent is an adult; it doesn't prove parenthood.
import { DpdpProvider, GuardianConsent, useWards, type VerificationProps } from "dpdp-kit/react";
import { type FormEvent, useEffect, useId, useState } from "react";

export function FamilyClient() {
  return (
    <DpdpProvider options={{ base: "/privacy" }}>
      <Family />
    </DpdpProvider>
  );
}

function Family() {
  const wards = useWards();
  const [names, setNames] = useState<Record<string, string>>({});
  const ids = wards.wards.map((w) => w.subjectId).join();
  useEffect(() => {
    if (ids) fetch("/family/names").then((r) => r.json()).then(setNames, () => {});
  }, [ids]);
  return (
    <>
      <p className="lede">Make privacy choices for your children until they turn 18.</p>
      <LinkChild onLinked={wards.reload} />
      {wards.wards.map((w) => (
        <GuardianConsent key={w.subjectId} ward={w.subjectId} wardName={names[w.subjectId] ?? "your child"} renderVerification={(props) => <CheckDetails {...props} />} />
      ))}
    </>
  );
}

/** The demo's link: the code the child's sign-up showed. Your app decides how it accepts a parent. */
function LinkChild({ onLinked }: { onLinked(): void }) {
  const [state, setState] = useState<"idle" | "failed">("idle");
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    const childId = new FormData(form).get("childId");
    const res = await fetch("/family/link", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ childId }) });
    setState(res.ok ? "idle" : "failed");
    if (res.ok) {
      form.reset();
      onLinked();
    }
  }
  return (
    <form className="signup" onSubmit={submit}>
      <label>
        Your child's code
        <input name="childId" required autoComplete="off" />
      </label>
      <button type="submit">Add child</button>
      {state === "failed" && <p className="error" role="alert">That code didn't work. Check it with your child.</p>}
    </form>
  );
}

/** The demo's check, against records the shop holds (lib/dpdp.ts). A real app might use DigiLocker. */
function CheckDetails({ verify, busy }: VerificationProps) {
  const id = useId();
  return (
    <form
      className="signup"
      onSubmit={(e) => {
        e.preventDefault();
        verify({ phone: new FormData(e.currentTarget).get("phone") }).catch(() => {});
      }}
    >
      <label htmlFor={id}>The mobile number on your account</label>
      <input id={id} name="phone" required inputMode="tel" autoComplete="tel" />
      <button type="submit" disabled={busy}>Confirm my details</button>
    </form>
  );
}
