---
title: Erasure and retention
description: Plans that say what to erase and why, and a runner that carries them out on time.
---

## Erasure plans

When consent is withdrawn, dpdp-kit works out what to erase:

```ts
const { erasure } = await dpdp.consent.withdraw(userId, ["analytics"]);
```

```jsonc
{
  "tables": [
    { "table": "users", "action": "erase-fields",
      "fields": [{ "field": "interests", "action": "erase", "after": "7d" }] }
  ],
  "processors": [{ "name": "posthog", "action": "erase", "ended": ["analytics"] }]
}
```

A field is erased only when **none** of its purposes remain. In the [example config](../config/), `phone` stays because `account` and `order_updates` still need it, and the plan says so (`action: "keep", keptFor: [...]`).

For an account deletion:

```ts
await dpdp.erasure.plan(userId, { reason: "account-deletion" });
// users → delete-rows, orders → hold (GST records, 8y, then anonymise), processors → erase
```

## "Erase" is not "delete this second"

Every plan carries `minimumRetention` from your config. Under Rule 8(3), stop using the data now, keep a restricted copy only for the Seventh Schedule purposes, and delete it once a year has passed since its last processing. The Rule's own example is an e-book platform that keeps order details and logs for a year "even if X deletes her account".

## Carrying it out

`withdraw()` schedules the plan as dated tasks, and `erasure.deleteAccount(userId)` plans and schedules an account deletion. Then run the retention runner on a schedule; once a day is plenty:

```ts
const report = await dpdp.retention.run();   // { done, failed, manual }
```

| Task | When it runs | What it does |
|---|---|---|
| `processor-stop` | straight away | calls the processor's `stop` hook (Section 6(6)) |
| `erase-fields` | after `minimumRetention` (and `afterWithdrawal`) | sets the fields to `NULL` in the person's rows |
| `delete-rows` | after `minimumRetention` (and `afterWithdrawal`) | deletes the person's rows: account deletion, or a table with `erase: "rows"` |
| `delete-files` | after `minimumRetention` (and `afterWithdrawal`) | deletes the person's [files in storage](../files/) |
| held table | after the legal hold (`keep`) | then anonymises (`NULL`s) or deletes, as `then` says |
| `processor-erase` | after `minimumRetention` | calls the processor's `erase` hook (Section 8(7)(b)) |

- **Safe to run from several servers.** Each task is claimed atomically, so it runs once.
- **Consenting again cancels it.** If someone withdraws consent and gives it again before the erasure is due, the tasks for data that's needed again are cancelled. The runner checks this once more just before it erases anything.
- **Failures are retried**, up to 5 times. `lastError` keeps the database's message for developers, for example when a column is `NOT NULL`.
- **A processor with no hook** gives a `manual` task. Handle it yourself (email their support), then `retention.markDone(taskId, "ticket 4411")`.
- **The retention runner doesn't erase consent records.** Keep them for as long as you may need to prove consent (Section 6(10)). Rule 8(3) requires at least a year; how much longer is your decision, with your lawyer.
- **The account goes last** (since 0.9.1). The person's rows in other tables are erased first, because deleting the account can clear whose rows those are (`ON DELETE SET NULL`). If one of those tables fails, the account waits while it's retried; after the fifth failure the account is deleted anyway, and the other task stays `failed` for you to handle.
- **Rows written in the meantime go too** (since 0.9.2). Just before the account is deleted, its other tables are erased once more, so a game played while the deletion was retried, or during the run, doesn't keep the person's name. A row written in the last moment before the delete can still slip through, so once someone asks to delete their account, stop them using it: sign them out and refuse new sessions.
- **Held tables need to outlive the account.** Don't link a held table, like invoices, to the users table with a foreign key. `ON DELETE CASCADE` deletes the invoices with the account. `SET NULL` loses whose invoices they are. `RESTRICT` makes the deletion fail. Keep `user_id` as a plain, indexed column; `audit --schema` checks this for Drizzle, Prisma and SQL schemas.
- **Data access** covers Postgres (Drizzle, Prisma, any client) and MongoDB.
- **Erasure sets columns to `NULL` by default.** For a `NOT NULL` column, say what to write instead with the field's `erase` setting (below).

```ts
fields: {
  nickname: { category: "identity", purposes: ["newsletter"], erase: "redact" }, // "[erased]"
  points:   { category: "behavioural", purposes: ["newsletter"], erase: { value: 0 } },
  email:    { category: "contact", purposes: ["newsletter"], erase: { value: ({ subjectId }) => `erased-${subjectId}@invalid` } }, // NOT NULL UNIQUE
},
```

The replacement must not identify the person: use their internal id, never a hash of their data. `dpdp-kit audit --schema` checks each setting against your columns (a `NOT NULL` column erased to `NULL`, or text into a number column), so a mistake fails CI now instead of the erasure a year from now.

## Delete whole rows

By default, a withdrawal, an objection or inactivity erases fields and keeps the rows; only an account deletion or an erasure request deletes rows. Some rows mean nothing without the person, though: a rating with no stars, a block with nobody blocked, a push token set to `NULL`. New in 0.9, say so on the table:

```ts
ratings: {
  table: "ratings",
  subject: "user_id",
  erase: "rows",
  fields: {
    stars:  { category: "behavioural", purposes: ["reviews"] }, // NOT NULL is fine: the row goes
    review: { category: "content", purposes: ["reviews"] },
  },
},
```

- **The rows go when no purpose is left** for any field in the table, whatever ended the last one. They wait for `minimumRetention` and `afterWithdrawal`, like any erasure.
- **While a purpose still needs a field, the row stays** and only the other fields are erased, each as its own `erase` says. `audit --schema` works out which fields that can happen to, and checks only those against `NOT NULL`.
- **The whole row goes**, with the columns that aren't in the data map. Don't use it for rows you need without the person, such as orders you count.
- **Check what references the table.** `ON DELETE CASCADE` deletes those rows too, and they may be other people's: deleting a poll deletes the votes in it.
- **A `legalHold` comes first**: the rows are held, and `then` says what happens after.

## Rows two people share

`init` writes these entries for you where the column names say whose each one is (since 0.10).

A game has two players, and a chat message has a sender and a receiver. Deleting an account deletes the rows whose `subject` is that person, so the other player would lose the game too. To keep the row and erase only the leaving person's part, map the table once per person, with a `legalHold` that ends at once and anonymises:

```ts
games_white: {
  table: "games",
  subject: "white_user_id",
  fields: { white_name: { category: "identity", purposes: ["account"], erase: { value: "Deleted player" } } },
  legalHold: { reason: "The opponent's history", keep: "0d", then: "anonymise" },
},
games_black: {
  table: "games",
  subject: "black_user_id",
  fields: { black_name: { category: "identity", purposes: ["account"], erase: { value: "Deleted player" } } },
  legalHold: { reason: "The opponent's history", keep: "0d", then: "anonymise" },
},
```

It still waits for `minimumRetention`. The id columns keep the person's id unless the foreign key clears it, so use `ON DELETE SET NULL` on them.

## Prove nothing is left

New in 0.10. An erasure task that's `done` says a statement ran. It doesn't say nothing was missed: a copy of someone's name can sit in a row that an earlier `ON DELETE SET NULL` cut loose. Ask the runner to look:

```ts
const report = await dpdp.retention.run({ verify: true });   // or dpdp.daily({ verify: true })
report.checks;
// [{ subjectId: "u1", checkedAt: "2027-12-27T03:00:00.000Z", ok: false,
//    left:      [{ field: "games_white.white_name", count: 2, linked: false }],
//    waiting:   [{ kind: "erase-fields", status: "pending", table: "invoices", dueAt: "2034-12-24T…" }],
//    unchecked: [] }]
```

Just before it deletes an account, it reads the person's names and contact details into memory. Once the account is gone, it looks in every table and folder in the data map for:

- **rows that still point at the person** (`linked: true`) and hold anything but the erased value;
- **rows that point at no one** (`linked: false`) and hold the same name, email address or phone number. A row that points at someone else is theirs, so another Asha's rows don't count;
- **files** in the person's folders.

What a legal hold still keeps is in `waiting`, not in `left`. One line of the result is saved as the `note` on the account's task, so `retention.tasks({ subjectId })` shows it later: `Checked 2027-12-27T03:00:00.000Z: nothing left; 1 task(s) still to come`.

**The data itself is never recorded.** Results name fields and count rows. The values stay in memory until the check is done, and a database error is reported only as the field that couldn't be searched, because its message can quote the data.

Check a person at any time with `erasure.verify()`. The account is gone by then, so pass what you know, such as the address they wrote from:

```ts
await dpdp.erasure.verify("u1", { known: { "users.email": "asha@example.in" } });
```

What it can't tell you:

- **Only the data map is searched.** Tables that aren't mapped, free text, backups, logs and your processors' copies aren't. `audit --schema` finds unmapped tables.
- **Only exact copies match**: not `Asha@Example.in` for `asha@example.in`, and not fields with `protect`, whose stored value differs each time.
- **It takes time.** Each name and contact column is searched by value, which reads the whole table unless the column has an index. That's why it's off by default.
- **An account under a legal hold isn't deleted**, so the runner doesn't check it. Use `erasure.verify()`.

## Processor hooks

Tell third parties to stop, and later to erase:

```ts
export const dpdp = createDpdp({
  config,
  store: drizzleStore(db),
  data: drizzleData(db, { schema }),
  processors: {
    msg91: {
      stop:  ({ subjectId }) => msg91.optOut(subjectId),
      erase: ({ subjectId }) => msg91.deleteContact(subjectId),
    },
  },
});
```

## Looking at tasks

```ts
await dpdp.retention.tasks({ status: "manual" }); // what needs a human
await dpdp.retention.markDone(taskId, "ticket 4411");
```
