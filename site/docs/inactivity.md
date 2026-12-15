---
title: Inactivity erasure
description: Erase the data of people who haven't come back in three years, after warning them, as Rule 8(1)–(2) requires of large platforms.
---

Rule 8(1) of the DPDP Rules and the Third Schedule make large platforms erase the data of people who stop using them. The Act's basis is Section 8(8): a purpose is deemed no longer served once the person hasn't approached you for the prescribed period. Under Section 8(11), only contact the person starts counts. It applies from **13 May 2027**, to three classes, counted by registered users in India:

| `class` | Who |
|---|---|
| `"e-commerce"` | An e-commerce entity with at least two crore registered users |
| `"online-gaming"` | An online gaming intermediary with at least fifty lakh registered users |
| `"social-media"` | A social media intermediary with at least two crore registered users |

The period is **three years** from when the person last approached you for the purpose or exercised their rights, or from 13 May 2027, whichever is later. So the first erasures fall due on 13 May 2030.

> **Our reading.** The Third Schedule counts from "the commencement of the Digital Personal Data Protection Rules, 2025". dpdp-kit reads that as 13 May 2027, when Rule 8 comes into force. It could also mean 13 November 2025, when the Rules were published, which would put the first erasures in November 2028. This is an interpretation, not settled law: check it with your lawyer. If they read it the other way, set `countFrom: "2025-11-13"` (below; new in 0.8, and 0.7 ignores it).

You may keep what the person needs to access their account, and any virtual token you issued that they can use for money, goods or services (a wallet balance, a gift card). Data another law makes you keep stays too.

Rule 8(2) adds a warning: at least **48 hours** before the period ends, tell the person their data will be erased unless they log in, get in touch or exercise their rights.

> dpdp-kit keeps the clock and drafts the warning. You send it, then record that you did. Whether you fall in a class is your own declaration: dpdp-kit can't count your users.

## Set it up

```ts
export default defineConfig({
  // …
  inactivity: {
    class: "e-commerce",
    keep: ["account", "wallet"], // purposes whose data stays: account access and virtual tokens
    // after: "3y",              // default and maximum
    // warnBefore: "7d",         // default; at least "48h"
    // countFrom: "2027-05-13",  // 0.8 and later. Default; "2025-11-13" for the other reading of "commencement"
  },
});
```

The audit fails when `countFrom` (0.8 and later) isn't a day from 13 November 2025 to 13 May 2027, `after` is longer than three years, `warnBefore` is shorter than 48 hours, or `keep` names a purpose you haven't declared. It warns when `keep` is empty, because then a person who comes back can't sign in.

People's activity is kept in the `dpdp_subjects` table. `DPDP_DDL` creates it. **Upgrading from 0.6?** Run `MIGRATE_0_6_DDL` once before you set `inactivity` (see [Storage](../storage/)); it's safe to run twice. Without `inactivity`, dpdp-kit never reads or writes the table.

With `inactivity` set, `createDpdp` throws `store-unsupported` for a custom store that has no subject methods. It can't see whether the table exists: if you forget the migration, recording activity fails and is reported to `onActivityError`, and `daily()` lists the `inactivity` step under `errors`.

## Record activity

Call `touch()` wherever the person approaches you: signing in, opening the app, placing an order. Section 8(11) counts contact "in person or by way of communication in electronic or physical form", so call it for support emails, phone calls and store visits too.

```ts
app.use(async (req, res, next) => {
  if (req.user) await dpdp.activity.touch(req.user.id);
  next();
});
```

It writes at most once an hour per person from each process, so it's cheap to call on every request. Pass a time to record an earlier visit: `touch(id, "2027-06-01T10:00:00Z")`. Activity never moves back, and a time more than five minutes in the future is refused.

dpdp-kit also records activity for you, but only for actions the person starts:

- granting or withdrawing consent, objecting, or lifting an objection, once it is accepted (a refused one doesn't count)
- opening a rights request
- any signed-in route of the [HTTP API](../http/)
- for a child or a person with a lawful guardian, their [guardian](../children/) acting for them: consenting, being checked, or listing their wards (`GET /wards`)

Guards, the access log and staff routes never count: your support team reading an account isn't the person coming back.

These automatic records never get in the way of the action itself. If one fails, the withdrawal or request still goes ahead, and the error goes to `onActivityError` (default `console.error`):

```ts
const dpdp = createDpdp({ config, store, onActivityError: (error, subjectId) => logger.warn({ error, subjectId }, "activity not recorded") });
```

A direct `dpdp.activity.touch()` throws instead, so you see the failure.

To start from your own records, import a last-login column once:

```ts
const rows = await db.select({ subjectId: users.id, lastActiveAt: users.lastLoginAt }).from(users);
await dpdp.activity.import(rows); // { imported: 48210, skipped: 312 }
```

Rows with no time (people who never signed in) are skipped and counted. A time in the future stops the import with `invalid-input`, after the rows before it are saved. Anyone dpdp-kit has no activity for isn't tracked, so import before 13 May 2030.

## Send the warnings

```ts
let after;
for (;;) {
  const batch = await dpdp.inactivity.pending(500, after);
  if (batch.length === 0) break;
  const sentIds = await sendWarnings(batch); // your own sender: email, SMS or push
  await dpdp.inactivity.markWarned(sentIds, { channel: "email" });
  after = batch.at(-1);
}
```

Each item has the person, their last activity, the date their data may be erased, and the drafted notice:

```ts
// { subjectId: "u1", lastActiveAt: "2026-12-01T00:00:00.000Z", eraseOn: "2030-05-12T18:30:00.000Z",
//   notice: { text: "We haven't seen you at Acme since 1 December 2026. …", kept: [...], missing: [] } }
```

For a child or a person with disability who has a lawful guardian, the item has `sendTo`: the verified guardian, who acts for them (Section 2(j)). Send the warning to that person instead.

The notice comes in English: translate it into each person's language before sending. Set `fiduciary.dpo` so it says who to contact; `missing` lists `"contact"` until you do.

`markWarned()` records only warnings that are due. One sent early, or for someone who has been back since, isn't recorded, and the person stays in `pending()`. A warning sent late moves erasure to 48 hours after it.

## Erasure

[`daily()`](../daily/) does the rest. Once a person's period has ended and 48 hours have passed since their warning, it schedules erasure:

- the fields of every purpose except those in `keep`
- fields, not whole rows, so the account itself stays, except in tables with [`erase: "rows"`](../erasure/#delete-whole-rows)
- due at once: the year of `minimumRetention` (Rule 8(3)) counts from the last activity, which was years ago
- legal holds still apply, as for any erasure
- processors are told to stop and erase, through their [hooks](../erasure/#processor-hooks)
- the consents to those purposes end: dpdp-kit records a withdrawal (channel `"dpdp-kit"`, evidence `dpdp:reason: "inactivity"`), so nothing keeps using a kept phone number for marketing, say. A person who comes back consents again

**Never without a recorded warning.** Someone whose period has ended but who was never warned stays in `pending()`, and the evidence report shows the warning as overdue. This is a safety default, not the law: a missing warning doesn't pause the legal duty. Rule 8(1) still requires the erasure, and the missed warning breaches Rule 8(2) on its own.

| | When |
|---|---|
| The period ends | `after` (three calendar years) from the last activity, or from `countFrom` (13 May 2027 by default) if later |
| The warning is due | `warnBefore` before the period ends |
| Erasure is due | When the period ends, or 48 hours after the warning if that's later |

If the person comes back after the warning, the warning no longer counts and their clock starts again. If they come back after erasure was scheduled, the tasks that haven't run are cancelled and the `inactivity.cancelled` [event](../events/) fires. The retention runner checks again before it erases, so a cancellation that failed halfway still stops it. Data already erased stays erased.

Deleting an account (`erasure.deleteAccount()`) removes the person's row in `dpdp_subjects`, so they are never warned or scheduled for inactivity afterwards.

Check one person:

```ts
await dpdp.inactivity.status("u1");
// { lastActiveAt, periodEnd, warnAt, warnedAt?, eraseOn?, scheduledAt?,
//   state: "active" | "warning-due" | "warned" | "erasure-due" | "erasure-scheduled" }
```

## Reports

`daily()` reports `inactivity: { warningsDue, scheduled }`, and fires `inactivity.scheduled` for each person whose erasure it schedules. The [evidence report](../evidence/) counts the people tracked, warnings pending, sent and overdue, and erasures scheduled. A warning that can no longer be given 48 hours before the period ends is listed under "What needs attention".
