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
