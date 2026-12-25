---
title: Quick start
description: From install to a passing audit and your first consent record, in five steps.
---

Want a look before you install? `npx dpdp-kit check-deletion` shows [what deleting an account does](../audit/#check-what-deleting-an-account-does) to your database, from the schema alone.

## 1. Install

```bash
npm install dpdp-kit
```

## 2. Declare your data

Write a first draft of `dpdp.config.ts` from your Drizzle, Prisma, Mongoose or SQL schema (for Supabase, `supabase/migrations`):

```bash
npx dpdp-kit init
```

It maps the columns that look personal to one purpose, and marks with a TODO what only you can decide. See [Start with init](../audit/#start-with-init). Then list each purpose you really hold personal data for, and map each personal field to its purposes:

```ts
// dpdp.config.ts
import { defineConfig } from "dpdp-kit";

export default defineConfig({
  fiduciary: { name: "Acme Pvt Ltd", grievanceUrl: "https://acme.in/privacy/grievance" },

  purposes: {
    account:       { basis: "legitimate-use", legitimateUse: "7(a)", retain: "while-active" },
    marketing_sms: { basis: "consent", retain: { afterWithdrawal: "0d" } },
  },

  data: {
    users: {
      table: "users",
      subject: "id",
      fields: {
        phone: { category: "contact", purposes: ["account", "marketing_sms"] },
        name:  { category: "identity", purposes: ["account"] },
      },
    },
  },

  minimumRetention: "1y", // Rule 8(3)
});
```

Every option is explained in [Declare your data](../config/).

## 3. Run the audit

```bash
npx dpdp-kit audit --schema src/db/schema.ts
```

It exits with code 1 on errors, so it can gate CI. `--schema` also compares the data map with your Drizzle schema, your Prisma schema with `--schema prisma/schema.prisma`, or your SQL with `--schema supabase/migrations`. See [Audit and CI](../audit/).

## 4. Create the dpdp instance

Add dpdp-kit's tables to your Drizzle schema so drizzle-kit creates them:

```ts
// src/db/schema.ts
export { accessLog, breachNotices, breaches, consentEvents, erasureTasks, rightsRequests } from "dpdp-kit/drizzle";
```

Then create one instance for your app:

```ts
// src/dpdp.ts
import { createDpdp } from "dpdp-kit";
import { drizzleData, drizzleStore } from "dpdp-kit/drizzle";
import * as schema from "./db/schema";
import config from "../dpdp.config";

export const dpdp = createDpdp({
  config,
  store: drizzleStore(db),             // consent records, rights requests, erasure tasks
  data: drizzleData(db, { schema }),   // reads and erases personal data in your tables
});
```

`createDpdp` runs the same checks as the audit and throws if the config has errors.

Using Prisma? Add `PRISMA_MODELS` from `dpdp-kit/prisma` to `schema.prisma`, run `prisma migrate dev`, and pass `store: prismaStore(prisma)` and `data: prismaData(prisma, { schema: prismaSchema(text) })`. See [Storage](../storage/#prisma-postgres).

Prefer to start from a working app? The [example apps](https://github.com/yogesh2902/dpdp-kit/tree/main/examples) run the same shop on Express + Prisma + Postgres and on Express + Mongoose + MongoDB.

Using MongoDB or Mongoose? Pass `store: mongoStore(db)` and `data: mongoData(db, { ObjectId })` from `dpdp-kit/mongodb`. See [Storage](../storage/#mongodb-and-mongoose).

## 5. Record consent, and run the retention runner

```ts
await dpdp.consent.grant(userId, ["marketing_sms"], {
  noticeVersion: "2026-11",
  language: "en",
  channel: "web",
});

await dpdp.consent.has(userId, "marketing_sms"); // true
```

When someone withdraws, `withdraw()` schedules the erasure. Run the daily upkeep to carry it out, prune old access logs and review access:

```ts
await dpdp.consent.withdraw(userId, ["marketing_sms"]);

import { startDaily } from "dpdp-kit/schedule";
startDaily(dpdp, { at: "03:00" }); // or call dpdp.daily() from node-cron, BullMQ or your platform's cron
```

See [Daily upkeep](../daily/) for the options.

## Next

- Put the audit on every pull request with the [GitHub Action](../audit/#in-github-actions).
- Learn how [erasure and retention](../erasure/) handle legal holds and the one-year rule.
- Record [rights requests](../rights/) with their due dates.
