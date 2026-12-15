---
title: Events
description: Listen for consent, erasure, rights and access changes to feed your own audit trail, alerts or analytics.
---

```ts
const off = dpdp.on("consent.withdrawn", ({ event, erasure }) => {
  analytics.forget(event.subjectId, event.purposes);
});

off(); // stop listening
```

## The events

| Event | Fires when | Carries |
|---|---|---|
| `consent.granted` | `consent.grant()` saved | `{ event, cancelled }`: `cancelled` is erasure from an earlier withdrawal that no longer applies |
| `consent.withdrawn` | `consent.withdraw()` saved | `{ event, erasure, tasks }` |
| `consent.objected` | `consent.object()` saved | `{ event, erasure, tasks }` |
| `consent.objection-lifted` | `consent.liftObjection()` saved | `{ event, cancelled, tasks }` |
| `erasure.scheduled` | erasure tasks were saved, from a withdrawal, an objection, an account deletion, an erasure request or inactivity | `{ plan, tasks }` |
| `retention.ran` | `retention.run()` finished | `{ report }` |
| `rights.opened` | `rights.open()` saved | `{ request }` |
| `rights.closed` | a request was resolved or rejected | `{ request }` |
| `rights.verified` | `rights.verifyIdentity()` saved | `{ request }` |
| `rights.corrected` | `rights.correct()` wrote the changes | `{ request, fields }` |
| `rights.nominated` | `rights.nominate()` saved | `{ nominee }` |
| `access.logged` | `access.log()` saved, including a refused out-of-purpose read | `{ entries }` |
| `inactivity.scheduled` | `daily()` scheduled erasure for a person inactive for the period, after their warning | `{ subjectId, warnedAt, plan, tasks }` |
| `inactivity.cancelled` | the person came back after that, so tasks that hadn't run were cancelled | `{ subjectId, cancelled }` |
| `subject.age-set` | `guardians.setAge()` saved | `{ subject, previous? }` |
| `guardian.linked` | `guardians.link()` saved a new link | `{ ward }` |
| `guardian.verified` | `guardians.verify()` succeeded | `{ ward }` |
| `subject.came-of-age` | `daily()` recorded a child as an adult on their `adultOn` | `{ subject, guardianId? }` |

Listeners are typed: the payload matches the event name.

## How listeners run

- **After the change is saved.** An event never fires for something that failed to save.
- **After the call returns.** Listeners run on the next turn of the event loop, so a slow webhook doesn't delay `grant()` or `withdraw()`.
- **They can't break anything.** If a listener throws or rejects, the call that fired it has already succeeded. The error goes to `onListenerError`, which defaults to `console.error`:

```ts
const dpdp = createDpdp({
  config,
  store,
  onListenerError: (error, event) => logger.warn({ error, event }, "dpdp listener failed"),
});
```

Listeners live in memory, in the process that made the change. For something that must happen exactly once, such as telling a vendor to erase, use [processor hooks](../erasure/#processor-hooks) and the retention runner, which retry and record the result.

## Ideas

- Send a Slack alert when `access.logged` has `outOfPurpose` entries.
- Mirror `consent.granted` and `consent.withdrawn` to your analytics tool's consent API.
- Email the person when `rights.opened` fires, acknowledging their request.
- Page someone when `retention.ran` reports failed tasks.
