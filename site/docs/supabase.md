---
title: Supabase
description: Map a Supabase project's personal data, check it in CI, and what to watch for with auth.users, Storage and the Data API.
---

> New in 0.8.

dpdp-kit reads a Supabase project's SQL, so you get the data map, the audit and the evidence report without an ORM. Start with the checks; they need no server. Add the runtime (consent records, rights requests, erasure) when you have a server, a scheduled job or an Edge Function that can reach your database.

## 1. A first config from your migrations

```bash
npm install dpdp-kit
npx dpdp-kit init
```

`init` finds `supabase/schemas/`, then `supabase/migrations/`, then `.sql` files in `supabase/`, and writes `dpdp.config.ts`. Point it somewhere else with `--schema`. It works out whose rows each table holds from the foreign keys to your people table: a `profiles.id` that references `auth.users`, and any column that references `profiles`. Where it can't tell, it leaves a TODO.

Then go through the TODOs: name each purpose you hold personal data for, and say which purposes each field serves. See [Configuration](../config/).

## 2. Map auth.users

Supabase Auth keeps people's sign-in details in `auth.users`, which your migrations don't create. It is personal data like any other table, so add it yourself:

```ts
data: {
  auth_users: {
    table: "auth.users",
    subject: "id",
    fields: {
      email: { category: "contact", purposes: ["account"], label: "Email address" },
      phone: { category: "contact", purposes: ["account"], label: "Mobile number" },
      raw_user_meta_data: { category: "identity", purposes: ["account"], label: "Name and picture from your sign-in provider" },
    },
  },
  // profiles, and the rest of your tables
},
```

Map only the columns you use: `phone` if you sign people in by SMS, `raw_user_meta_data` if a sign-in provider such as Google fills it. `audit --schema` doesn't look for `auth.users` in your SQL, because Supabase creates it.

## 3. Check it in CI

```bash
npx dpdp-kit audit --schema supabase/migrations
```

It fails on personal-looking columns that aren't in the data map, map entries whose table or column is gone, and erase settings a column can't take, such as erasing a `NOT NULL` column to `NULL`. A folder with `.sql` files is read as SQL even if it holds code, and nothing under `supabase/functions/` is ever imported, so `--schema supabase` never runs your Edge Functions. Run it on every pull request:

```yaml
# .github/workflows/dpdp.yml
name: DPDP
on: [pull_request]
jobs:
  audit:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 22
      - run: npm ci
      - uses: yogesh2902/dpdp-kit@v0
        with:
          schema: supabase/migrations
```

See [Audit and CI](../audit/).

## 4. Supabase is your Data Processor

Supabase stores and processes the data for you, so list it under `processors`, with every purpose whose data it holds:

```ts
processors: {
  supabase: {
    purposes: ["account", "orders"],
    description: "Database, sign-in and file storage",
    countries: ["IN"],
    contract: "Supabase DPA, accepted 2026-12-01, security clause",
  },
},
```

- **`countries`**: the region your project runs in (`ap-south-1` is Mumbai), plus every country the processor's support staff can reach the data from. Check Supabase's own terms; don't assume `["IN"]`. See [Transfers](../transfers/).
- **`contract`**: Rule 6(1)(f) requires your contract with each Data Processor to provide for reasonable security safeguards. Record where yours does: for Supabase, its Data Processing Addendum (DPA).

List the services behind your Supabase project too, such as the SMS provider for phone sign-in and the email provider for magic links, if they receive personal data.

## 5. Row-level security is your access control

Rule 6(1)(b) asks for appropriate measures to control access to your computer resources. On Supabase that is mostly row-level security: who can read which rows through the Data API. Write down what you actually do, in a sentence:

```ts
security: {
  accessControl: "Row-level security on every table; the service role key only on our server; dashboard access with two-factor sign-in",
},
```

The audit can't check that this is true. See [Security safeguards](../security/#write-down-the-rest).

## 6. Files in Storage

Deleting a row, including a person's row in `auth.users`, doesn't delete their files in Supabase Storage. Profile pictures, uploads and receipts stay in the bucket unless you remove them through the Storage API. A common layout keeps each person's files in a folder named after their user id. List those folders in the config:

```ts
files: {
  uploads: { bucket: "uploads", path: "{subjectId}/", category: "content", label: "Photos you upload", purposes: ["account"] },
},
```

With the dpdp-kit runtime, pass `supabaseFiles()` a client made with the service role key, and the [retention runner](../erasure/#carrying-it-out) deletes the files when the person's data is due for erasure. New in 0.9:

```ts
import { createClient } from "@supabase/supabase-js";
import { supabaseFiles } from "dpdp-kit/supabase";

const admin = createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!);

export const dpdp = createDpdp({
  config,
  store: postgresStore(query),
  data: postgresData(query),
  files: supabaseFiles(admin),
});
```

Don't delete files with SQL: [Supabase refuses](https://github.com/supabase/storage/blob/master/migrations/tenant/0055-prevent-direct-deletes.sql) `DELETE FROM storage.objects`, so a function that also deletes the account fails as a whole. `npx dpdp-kit check-deletion` finds such functions in your migrations (since 0.10).

Without the runtime, delete the files yourself before you delete the account: list the person's folder and remove what's in it, nested folders too. See [Files in storage](../files/).

## 7. The runtime on Supabase Postgres

The runtime talks to your database over a Postgres connection, with `dpdp-kit/postgres` and any Postgres client. On a Node.js server:

```ts
import pg from "pg";
import { createDpdp } from "dpdp-kit";
import { postgresData, postgresStore } from "dpdp-kit/postgres";
import config from "./dpdp.config";

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const query = async (text: string, params: readonly unknown[]) => (await pool.query(text, [...params])).rows;

export const dpdp = createDpdp({ config, store: postgresStore(query), data: postgresData(query) });
```

Use the connection string from your project's Connect panel: the direct connection, or the session pooler, for a server that stays up.

Create dpdp-kit's tables in a migration (`supabase migration new dpdp_kit`), with the SQL in `DPDP_DDL`:

```bash
node -e 'import("dpdp-kit/postgres").then((m) => console.log(m.DPDP_DDL))'
```

**Keep them out of the Data API.** The tables are created in `public`, which Supabase exposes through its Data API. Consent records, rights requests and the access log are not for your app's users to read. In the same migration:

```sql
alter table public.dpdp_consent_events enable row level security;
alter table public.dpdp_requests enable row level security;
alter table public.dpdp_erasure_tasks enable row level security;
alter table public.dpdp_access_log enable row level security;
alter table public.dpdp_breaches enable row level security;
alter table public.dpdp_breach_notices enable row level security;
alter table public.dpdp_privacy_notices enable row level security;
alter table public.dpdp_subjects enable row level security;
revoke all on public.dpdp_consent_events, public.dpdp_requests, public.dpdp_erasure_tasks,
  public.dpdp_access_log, public.dpdp_breaches, public.dpdp_breach_notices,
  public.dpdp_privacy_notices, public.dpdp_subjects from anon, authenticated;
```

With no policies, only your server's connection can read and write them. dpdp-kit's own tables are never checked by `audit --schema`.

## 8. Edge Functions

New in 0.9, the runtime works in Edge Functions too. CI runs the built package in Supabase's Edge Runtime on every change: consent, withdrawal, rights, erasure of rows and files, and encryption.

Keep the config where the functions can import it, such as `supabase/functions/_shared/dpdp.config.ts`, and run the checks with `--config supabase/functions/_shared/dpdp.config.ts`. Map the package name in the function's `deno.json`:

```json
{ "imports": { "dpdp-kit": "npm:dpdp-kit@^0.9", "dpdp-kit/": "npm:/dpdp-kit@^0.9/" } }
```

A function for the [daily upkeep](../daily/), to call from Supabase Cron:

```ts
// supabase/functions/dpdp-daily/index.ts
import pg from "npm:pg@8";
import { createClient } from "npm:@supabase/supabase-js@2";
import { createDpdp } from "dpdp-kit";
import { postgresData, postgresStore } from "dpdp-kit/postgres";
import { supabaseFiles } from "dpdp-kit/supabase";
import config from "../_shared/dpdp.config.ts";

const pool = new pg.Pool({ connectionString: Deno.env.get("SUPABASE_DB_URL"), max: 2 });
const query = async (text: string, params: readonly unknown[]) => (await pool.query(text, [...params])).rows;
const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

const dpdp = createDpdp({ config, store: postgresStore(query), data: postgresData(query), files: supabaseFiles(admin) });
const secret = Deno.env.get("DPDP_DAILY_SECRET");

Deno.serve(async (req) => {
  // The anon key is public, so a valid Supabase token isn't enough to run this.
  if (!secret || req.headers.get("x-daily-secret") !== secret) return new Response("Forbidden", { status: 403 });
  const { retention, errors } = await dpdp.daily();
  return Response.json({ done: retention?.done.length, failed: retention?.failed.length, errors: errors.map((e) => e.step) });
});
```

Functions have a time limit. If one stops partway, a later run picks up the tasks it didn't finish.

## Adults-only apps

If your app asks for a date of birth only to turn away anyone under 18, the audit warns `children-config-missing`. Declare that you refuse children instead, and say how: see [Adults-only services](../children/#adults-only-services). If children can use your app, see [Children's data](../children/).
