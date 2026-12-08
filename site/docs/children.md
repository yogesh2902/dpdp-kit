---
title: Children
description: Record who is a child, let a checked parent consent for them, and refuse tracking and targeted advertising, as Section 9 asks.
---

> New in 0.7. The duties start on 13 May 2027.

Section 9 of the Act covers children: anyone under 18 (Section 2(f)).

- **9(1):** before you process a child's personal data, get the verifiable consent of their parent or lawful guardian.
- **9(2):** don't process their data in a way likely to harm their well-being.
- **9(3):** don't track them, monitor their behaviour, or target advertising at them.

Rule 10 says how to check the parent. Rule 11 covers the lawful guardian of an adult with disability. Rule 12 and the Fourth Schedule exempt some organisations and purposes.

dpdp-kit records each person's age status and their guardian, keeps how the guardian was checked, and makes `consent.has()` and the [guards](../guards/) follow Section 9.

Is your service for adults only? See [Adults-only services](#adults-only-services) instead (in releases after 0.7.0).

## Turn it on

Add `children` to the config:

```ts
export default defineConfig({
  // …
  purposes: {
    account:   { basis: "legitimate-use", legitimateUse: "7(a)", retain: "while-active" },
    offers:    { basis: "consent", retain: { afterWithdrawal: "0d" }, tracking: false },
    analytics: { basis: "consent", retain: { afterWithdrawal: "30d" }, tracking: "behavioural-monitoring" },
    ads:       { basis: "consent", retain: { afterWithdrawal: "0d" }, tracking: "targeted-advertising" },
  },
  children: {},
});
```

It needs the `dpdp_subjects` table. Every built-in store has it. On tables from 0.6, add it once:

- Postgres or Drizzle: run `MIGRATE_0_6_DDL` (from `dpdp-kit/postgres` or `dpdp-kit/drizzle`), or add `subjects` to your Drizzle schema and generate a migration. It's safe to run twice.
- Prisma: add the `DpdpSubject` model from `PRISMA_MODELS` and run `prisma migrate dev`.
- MySQL: run the `dpdp_subjects` statement from `MYSQL_DDL`.
- SQLite: run `SQLITE_DDL` again.
- MongoDB: nothing to do.

See the upgrade note on [Storage](../storage/#drizzle-postgres). On a store without the table, `createDpdp` throws `store-unsupported`.

Without `children`, nothing changes: dpdp-kit never reads `dpdp_subjects`.

## Mark what tracks

Set `tracking` on each purpose:

- `"tracking"`, `"behavioural-monitoring"` or `"targeted-advertising"`: the purpose does what Section 9(3) bars. It is always refused for a child, even with a parent's consent.
- `false`: it does none of them.

The audit warns when a purpose holds behavioural data or an advertising id (`gaid`, `idfa`) and `tracking` isn't set.

## Record a person's age

```ts
await dpdp.guardians.setAge(userId, { status: "child", adultOn: "2031-04-05", basis: "date-of-birth" });
await dpdp.guardians.setAge(userId, { status: "adult", basis: "self-declared" });
```

- **`status`:** `"child"`, `"adult"`, or `"guarded-adult"` (an adult with disability who has a lawful guardian, Rule 11).
- **`adultOn`:** the day a child turns 18. Store this, not the date of birth: dpdp-kit doesn't need the birth date.
- **`basis`:** how you know. `"self-declared"`, `"date-of-birth"`, `"document"` and `"declared-by-guardian"` are common. The [evidence report](../evidence/) counts self-declared adults separately.

Someone recorded as a child stays one until `adultOn`. Anything that lets them consent for themselves sooner needs `override` with the reason, or it throws `age-status-locked`: recording them as an adult, an earlier `adultOn`, or a guarded adult recorded as a child. Changing between child and guarded adult also ends the guardian link, since Rules 10 and 11 check different things:

```ts
await dpdp.guardians.setAge(userId, { status: "adult", basis: "document", override: "Passport checked by support:anita" });
```

Moving someone the other way, to child, never needs an override.

People with no age status recorded are treated as adults. This is dpdp-kit's design default, not a legal position: for a product children are likely to use, it's a real risk. Ask the age where you sign people up. In releases after 0.7.0, the [evidence report](../evidence/) lists anyone with no age status recorded under "What needs attention".

## Link and check the guardian

```ts
await dpdp.guardians.link(childId, parentId, { kind: "parent" });
await dpdp.guardians.verify(childId, { token: digiLockerToken });
```

`link()` records who consents for the child. `kind` is `"parent"` or `"lawful-guardian"`. An adult with disability has a `"lawful-guardian"` only. Someone who needs a guardian themselves can't be one. Linking a different guardian replaces the old one. The new guardian has to be checked, and only their consents count from then on: the old guardian's grants stop counting, so ask the new one to confirm what they want.

`verify()` calls your check and records the result. You write the check and pass it to `createDpdp`:

```ts
const dpdp = createDpdp({
  config,
  store,
  async verifyGuardian({ guardianId, kind, details }) {
    const result = await digiLocker.checkAge(details.token);   // your code
    return result.adult ? { ok: true, method: "virtual-token", ref: result.id } : { ok: false, reason: "not an adult" };
  },
});
```

Return how you checked, as `method`:

| Method | Rule | Meaning |
|---|---|---|
| `held-records` | 10 | Reliable identity and age details you already hold, e.g. the parent's own verified account |
| `provided-details` | 10 | Identity and age details the parent gave you voluntarily |
| `virtual-token` | 10 | A virtual token from an entity authorised by law or the government, such as DigiLocker |
| `court-order` | 11 | Appointed by a court |
| `rpwd-s15` | 11 | Appointed by a designated authority under Section 15 of the Rights of Persons with Disabilities Act, 2016 |
| `national-trust-s13` | 11 | Appointed by a local level committee under Section 13 of the National Trust Act, 1999 |

A parent needs a Rule 10 method, and the lawful guardian of an adult with disability a Rule 11 one. Any other method throws `invalid-input`.

Every attempt is recorded in the ward's row, with the time, the method or the reason it failed (the last 100). The details you pass to the hook are never stored. A failed check throws `guardian-verification-failed`.

> **What the check proves.** Rule 10 asks you to check that the person is an identifiable adult. It doesn't ask you to prove they are the child's parent, and dpdp-kit doesn't claim to. Decide in your own process how you accept that someone is the parent, and say so in your notice.

## Consent for a child

The guardian consents with `consent.grant()`, naming themselves:

```ts
await dpdp.consent.grant(childId, ["offers"], { guardian: parentId });
```

It throws `not-a-ward` if they aren't the linked guardian, and `guardian-not-verified` until `verify()` has succeeded. The event records the guardian in its `evidence`, under keys dpdp-kit reserves:

| Key | Holds |
|---|---|
| `dpdp:guardian` | the guardian's id |
| `dpdp:guardianKind` | `parent` or `lawful-guardian` |
| `dpdp:verifiedBy` | the method |
| `dpdp:verifiedAt` | when the check succeeded |
| `dpdp:verificationRef` | your reference for the check, if any |

`guardianOf(event)` reads them back. They are hashed with the rest of the event, so `verify()` finds an edited one. Your own evidence can't use keys starting `dpdp:`: `grant()` throws `reserved-evidence-key`, so nobody can forge a guardian's consent.

`consent.withdraw()` with `guardian` has the same checks: the guardian must be linked (`not-a-ward`) and verified (`guardian-not-verified`). Without `guardian`, it's the person withdrawing their own consent, which a child or guarded adult can always do: a withdrawal counts whoever makes it.

## What a child's consent record allows

`consent.check()` says whether a purpose is allowed, and why not:

```ts
await dpdp.consent.check(childId, "offers");     // { allowed: false, reason: "guardian-required" }
await dpdp.consent.check(childId, "analytics");  // { allowed: false, reason: "child-barred" }
```

For a child before `adultOn`:

| Purpose | Allowed when |
|---|---|
| Exempt under the Fourth Schedule (`childExempt`) | As for anyone else |
| With `tracking` | Never: `child-barred` |
| Consent | The guardian linked and verified now granted it, and nobody withdrew it. The child's own grant doesn't count: `guardian-required` |
| Legitimate use | As for anyone else (see below) |

For a guarded adult (Rule 11), only Section 9(1) applies. Section 9(3) and the Fourth Schedule are about children. Every consent purpose, `tracking` and `childExempt` ones included, needs their lawful guardian's consent. Legitimate uses are as for anyone else.

Someone who needs a guardian can withdraw a consent or object to a Section 7(a) use themselves. Only their guardian can lift an objection: `liftObjection()` without `{ guardian }` is refused with `guardian-required`.

`has()` is `check().allowed`. `active()` lists only the purposes that count. The guards answer 403 with the reason:

```json
{ "error": "consent_required", "purpose": "offers", "reason": "guardian-required", "message": "Your parent or guardian needs to agree to this for you." }
```

### Legitimate uses

Section 9(1) asks for a parent's consent "before processing any personal data of a child". Part B of the Fourth Schedule exempts some Section 7(b) uses, which suggests 9(1) reaches legitimate uses too. This is an open question: ask your lawyer. dpdp-kit doesn't block legitimate uses for children. Instead the audit warns (`child-legitimate-use`) for each legitimate use that isn't exempt. For each one, either find the Fourth Schedule item that covers it and set `childExempt`, or make it a consent purpose.

## The Fourth Schedule

Rule 12 lifts Section 9(1) and 9(3) for some organisations (Part A) and purposes (Part B), each "restricted to the extent necessary". It applies to children only, not to guarded adults. Mark an exempt purpose with the item and how you limit it:

```ts
purposes: {
  sos_location: {
    basis: "consent",
    retain: "1d",
    tracking: "tracking",
    childExempt: { item: "B4", note: "Live location only while the SOS screen is open, kept a day" },
  },
},
```

| Item | Who or what |
|---|---|
| A1 | A clinical establishment, mental health establishment or healthcare professional, for health services |
| A2 | An allied healthcare professional, for a treatment or referral plan |
| A3 | An educational institution, for tracking and behavioural monitoring in its educational activities, or for safety |
| A4 | An individual in whose care children in a crèche or child day care centre are entrusted, for tracking for safety |
| A5 | Transport for those, for tracking location during travel |
| B1 | A function under a law, in the child's interest |
| B2 | A subsidy, benefit, service, certificate, licence or permit under Section 7(b) |
| B3 | Creating a user account limited to communication by email |
| B4 | The child's real-time location, for their safety |
| B5 | Keeping information likely to harm the child's well-being away from them |
| B6 | Confirming that a person isn't a child, or the due diligence of Rule 10 |

A Part A item applies only to that kind of organisation. Say which one you are with `children: { partA: "A3" }`; the audit fails on a Part A item that doesn't match. It warns when `note` is empty.

## Coming of age

`daily()` finds children whose `adultOn` has come. It records them as adults, ends the guardian link, and fires `subject.came-of-age`:

```ts
const report = await dpdp.daily();
report.children; // { cameOfAge: ["u_812", "u_907"] }
```

Consents the guardian gave stay valid. Neither the Act nor the Rules say this: it's dpdp-kit's default, and we recommend asking the new adult to confirm them. From then on their own choices count. A guarded adult never changes on their own: record a change with `setAge()` and `override`.

A child counts as an adult from the start of `adultOn` in UTC, which is 5:30 am in India.

## Screens and routes

The [HTTP API](../http/#routes) serves the person's age (`GET` and `POST /age`) and a guardian's wards (`/wards`), and refuses a child's own consent with 403 `guardian-required`. A person can say they are a child, or an adult when nothing is recorded. Someone who already needs a guardian can't change their own record at all (409 `age-status-locked`). Only your code, with `setAge()`, records someone as having a lawful guardian, or a child as an adult early.

[React](../react/#children) and [React Native](../react-native/) have `<AgeQuestion>` and `<GuardianConsent>`, with `useAge()` and `useWards()` for screens of your own. Linking a parent to a child stays in your code: decide how you accept that someone is the parent, then call `guardians.link()`.

## Read and list

```ts
await dpdp.guardians.status(childId);
// { subjectId, ageStatus: "child", adultOn: "2031-04-05", ageBasis: "date-of-birth",
//   needsGuardian: true, guardian: { id, kind: "parent", linkedAt, verified: { method, ref, at } } }

await dpdp.guardians.wards(parentId); // everyone this guardian consents for now
```

## Events

| Event | Carries |
|---|---|
| `subject.age-set` | `{ subject, previous? }` |
| `guardian.linked` | `{ ward }` |
| `guardian.verified` | `{ ward }` |
| `subject.came-of-age` | `{ subject, guardianId? }` |

## In the evidence report

With `children` set, the [evidence report](../evidence/) adds a section on children: your Part A class, exempt purposes with their notes, purposes refused for children, how many people have each age status (self-declared adults counted apart), and verified guardians by method.

It also lists what code can't check, for a person to review:

- **Section 9(2):** no processing likely to harm a child's well-being. Review each purpose children can reach, and record the review.
- **Rule 10:** the check shows the guardian is an identifiable adult, not that they are the parent.

## Adults-only services

> In releases after 0.7.0. 0.7.0 doesn't have `adultsOnly`: `defineConfig` rejects it as a type error, a JavaScript config is run without it, and the audit still warns `children-config-missing`.

Some services refuse children altogether: a dating app, or one that sells alcohol, asks the date of birth at sign-up and turns away anyone under 18. Such a service collects a date of birth, so the audit warns `children-config-missing`, but `children` would be wrong: it turns on guardian consent for children the service never accepts. Declare that you refuse children instead, and say how:

```ts
export default defineConfig({
  // …
  adultsOnly: { note: "Date of birth asked at sign-up; anyone under 18 can't create an account, and what they entered isn't kept" },
});
```

With `adultsOnly`:

- The audit doesn't ask for `children`. It fails if `note` is empty (`adults-only-note-missing`), or if `children` is set too (`children-adults-only-conflict`).
- The [evidence report](../evidence/) says the service refuses anyone under 18, quotes your `note`, and lists what to review by hand.
- Recording a child or a guardian's consent fails with `adults-only`: `guardians.setAge()` and the other `guardians` methods, and `consent.grant()` with `{ guardian }`. Nothing reads or writes `dpdp_subjects`, so it works on any store.

dpdp-kit can't tell who is a child. Your sign-up check refuses them, and `adultsOnly` records that you do.

Item B6 of the Fourth Schedule covers this check. Under Rule 12, processing to confirm that a person isn't a child is exempt from Section 9(1) and 9(3), restricted to the extent necessary. In dpdp-kit's reading, that lets you ask for and check a date of birth before you know whether the person is a child, without a parent's consent; it doesn't cover keeping what a refused child entered, or using it for anything else. Whether your check is enough, for example whether a self-declared date of birth will do, is for you and your lawyer to decide.

## What the audit checks

| Code | Level | When |
|---|---|---|
| `children-config-missing` | warning | A field has `childSignal`, or looks like a date of birth or an age, and there is neither `children` nor `adultsOnly` (after 0.7.0) |
| `child-tracking-undeclared` | warning | With `children`: a purpose holds behavioural data or an advertising id, and `tracking` isn't set |
| `child-legitimate-use` | warning | With `children`: a legitimate use that isn't exempt |
| `child-exemption-note-missing` | warning | `childExempt` without a `note` |
| `child-exemption-class-mismatch` | error | A Part A item that isn't your `children.partA` |
| `invalid-child-exemption` | error | An item that isn't in the Fourth Schedule, or an unknown `partA` |
| `invalid-tracking` | error | `tracking` isn't `false` or one of the three kinds |
| `adults-only-note-missing` (after 0.7.0) | error | `adultsOnly` without a `note` saying how children are refused |
| `children-adults-only-conflict` (after 0.7.0) | error | Both `children` and `adultsOnly` are set |

The warnings are new in 0.7, so they don't fail `--strict` until 0.8.
