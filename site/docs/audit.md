---
title: Audit and CI
description: See what deleting an account does to your database, start a config from your schema, then fail the build when the data map is wrong or drifts.
---

## Check what deleting an account does

New in 0.10. Before you write any config, see what your database does when a person's account is deleted:

```bash
npx dpdp-kit check-deletion                                  # finds the schema itself
npx dpdp-kit check-deletion --schema supabase/migrations     # or say where it is
```

```
Read 4 table(s) from supabase/migrations.

When a row in users is deleted:

✖ The deletion can fail
    - reviews.faculty_id references users (ON DELETE RESTRICT), so deleting a users row fails while
      reviews rows point at it
  → Delete or clean up these rows first, or change the foreign key: CASCADE if they should go too,
    SET NULL (on a column that allows it) if they must stay.

✖ Personal data stays after the account is gone
    - games.white_user_id is set to NULL and white_name stays
    - games.black_user_id is set to NULL and black_name stays
  → Erase these columns first and delete the account last, in one transaction. Afterwards nothing
    says whose the rows were.
```

It reads the same schemas as [`init`](#start-with-init), changes nothing, and doesn't need dpdp-kit installed. SQL and Prisma files are only read. A Drizzle or Mongoose schema is code, so it's loaded, as the other commands do.

- **✖ goes wrong unless your code prevents it**: foreign keys that block the deletion, and personal columns left in rows whose link is cleared.
- **⚠ depends on what the rows mean**: rows of someone else's that `ON DELETE CASCADE` takes too, rows that point at a person with no foreign key, and personal data with nothing that says whose it is.
- **Login codes.** better-auth (`verification`) and Auth.js (`VerificationToken`) keep the email address or phone number each code was sent to in a column called `identifier`, with nothing else that says whose it is.
- **Supabase Storage.** If your SQL uses it, the report says that files stay when the account goes. (Supabase's [guide](https://supabase.com/docs/guides/auth/managing-user-data#deleting-users) says the deletion fails while the person owns files. That was the case until Storage dropped the foreign key.) It also finds functions that run `DELETE FROM storage.objects`: Supabase refuses that, so the whole function fails, account and all.
- **It can't see your code.** If you already erase those rows before the account, the line is still there. It also goes by column names, so it misses personal data in free text or JSON.
- SQLite follows foreign keys only when `PRAGMA foreign_keys` is on, and MongoDB has none, so there every linked collection is listed as one your code must cover.

It reports and exits 0. In CI, `--strict` exits 1 when there's a ✖, and the [GitHub Action](#in-github-actions) can run it on every pull request. From code, `checkDeletion(schema)` returns the findings, and `formatDeletionReport()` this text.

To have the deletion done for you, in the right order and with proof, map the data and use [`dpdp.erasure.deleteAccount()`](../erasure/).

## Start with init

No config yet? `init` reads your schema and writes a first draft of `dpdp.config.ts`:

```bash
npx dpdp-kit init                                  # finds the schema itself
npx dpdp-kit init --schema prisma/schema.prisma    # or say where it is
```

Without `--schema` it looks, in order, for `prisma/schema.prisma` or a `prisma/schema/` folder, the `schema` in `drizzle.config.*` (one file or folder; with several, pass `--schema`), `src/db/schema.ts`, `src/models.ts`, and Supabase's `supabase/schemas/`, `supabase/migrations/`, or `.sql` files in `supabase/` itself.

A table's own `id` is whose row it is for tables named for people (`users`, `customers`). A table that links to another people table uses the link instead: `project_members.user_id`, or `customers.user_id` when there's a `users` table. A foreign key to a people table outside the schema counts too, so a Supabase `profiles` table whose `id` references `auth.users` uses `id`.

New in 0.8, `init` follows foreign keys through tables that extend a people table one to one. A table whose primary key references a people table's primary key is a people table too: `profiles` above, and `private_profiles` when its `id` references `profiles (id)`. Then any column whose foreign key points at one of them says whose rows they are, whatever it's called: `spots.created_by` or `spot_fixes.sent_by`, referencing `profiles (id)`. When a table has more than one, and column names say whose each is, the table is mapped once per person (since 0.10): `games_white` by `white_user_id` with `white_name`, and `games_black` by `black_user_id` with `black_name`, so [each one's deletion keeps the other's row](../erasure/#rows-two-people-share). Otherwise a column named for a person (`user_id`, `person`) wins, then the primary key, then the first column, and a TODO above `subject` says to check it. In a `reports` table with `reporter_id` and `user_id`, the draft picks `user_id`, and the TODO notes that a person's rows are found by `subject` alone, so reports they only sent, through `reporter_id`, aren't in their access or erasure requests.

When the schema references Supabase's `auth.users`, the draft also has a commented example mapping its `email` and `phone`, which Supabase keeps for sign-in. Your SQL doesn't create that table, so the audit can't see its columns or warn about them: map the ones you hold.

The draft maps every column whose name looks personal, the same way the [drift check](#catch-schema-drift) recognises them:

- **One purpose to start**, `account`, with `basis: "consent"` and a TODO description. Which purposes you have, and whether each rests on consent or a legitimate use, is your company's decision. Split it up and change it.
- **Whose rows they are.** A users, customers or members table uses its own `id`. Other tables use a `user_id`, `customer_id`, `member_id` or `owner_id` column, or a foreign key to the users table. A table with personal columns and none of these is left commented out with a TODO.
- **Tables it can't map by itself** (since 0.9.3). A table can belong to a person without a column name that looks personal, like `wallets` with `user_id` and `balance`. A TODO under `data` lists each one, with the column that says whose rows they are and what else it holds. Map them yourself, or they'll be missing from the person's access and erasure requests. `audit --schema` warns about each until you do (since 0.10). Tables that belong to a person only through another one, such as `order_items` through `orders`, are listed after them (since 0.10). They can't be mapped, as they have no column with the person's id.
- **Clear cases** (phone, email, Aadhaar, date of birth) are mapped with their category. Columns that are personal only sometimes, like `name` or `city`, are mapped with `// TODO: confirm`. In a table with no subject column they go in `notPersonal` with a TODO instead.
- **Erase settings the column can take**, by the same check the audit runs: `"redact"` for a `NOT NULL` text column, a placeholder per person for a `NOT NULL` email, which is often `UNIQUE` too.
- **`childSignal: true`** on date of birth and age columns.
- The fiduciary name from `package.json`, and `minimumRetention: "1y"`.

`dpdp-kit audit --schema` on the same schema then reports no errors. It still warns about what only you can fill in: grievance and DPO contacts, how people make requests, your security safeguards, and how high-risk fields such as Aadhaar numbers are protected. Those warnings are the to-do list.

`init` won't overwrite a config: pass `--force` to replace it, `--out <file>` to write somewhere else, or `--stdout` to print the draft.

Every command prints its options with `--help` (`npx dpdp-kit init --help`). An option it doesn't know, or one missing its value, stops it with exit code 1 before it reads or writes anything.

## Run the audit

```bash
npx dpdp-kit audit            # exit code 1 on errors
npx dpdp-kit audit --strict   # also fail on warnings
```

```
✖ error    data.users.fields.phone.purposes
             Unknown purpose "acount". Declare it under `purposes` or fix the spelling.
⚠ warning  fiduciary.grievanceUrl
             Add where people can raise a grievance. Section 8(10) requires a grievance mechanism, and Section 5(1)(ii) requires the notice to say how to use it.
```

Warnings from checks added in the current minor version are shown, but don't fail `--strict` until the next one, so upgrading doesn't break your build. In 0.7 those are `inactivity-keep-empty` and the [children](../children/#what-the-audit-checks) warnings: `children-config-missing`, `child-tracking-undeclared`, `child-legitimate-use` and `child-exemption-note-missing`.

The config is found automatically (`dpdp.config.ts` and similar), or pass `--config path`. The same checks run when the app starts: `createDpdp` throws if the config has errors.

## Catch schema drift

A data map is only useful while it matches the database. Point the audit at your Drizzle schema (Postgres, MySQL or SQLite), your Prisma schema, your Mongoose models, or the SQL that creates your tables:

```bash
npx dpdp-kit audit --schema src/db/schema.ts       # or a folder of Drizzle schema files
npx dpdp-kit audit --schema prisma/schema.prisma   # or a folder of .prisma files
npx dpdp-kit audit --schema src/models.ts          # a file that exports Mongoose models
npx dpdp-kit audit --schema supabase/migrations    # plain SQL: a .sql file, or a folder of them
```

```
✖ error    schema.users.aadhaar_number
             Looks like personal data (identity, matched "aadhaar") but isn't in the data map. Add it under `data`
             with the purposes it's held for, or add "users.aadhaar_number" to `notPersonal`.
✖ error    data.users.fields.interests
             Column "interests" isn't in table "users". Fix the name, or remove it if the column was dropped.
⚠ warning  schema.users.gender
             Looks like personal data (identity, matched "gender") but isn't in the data map. ...
```

It checks both directions:

- **New personal columns nobody mapped.** Columns are recognised by name: phone and email, Aadhaar, PAN, passport and voter ID, date of birth, names, addresses and PIN codes, UPI, IFSC and bank details, IP addresses and device IDs, health, biometric and location data. Clear cases are errors. Columns that are personal only sometimes, like `name`, `username` or `city`, or anything named for a company or branch, are warnings.
- **Tables that belong to a person but aren't mapped** (since 0.10). `wallets` with `user_id` and `balance` has no personal-looking column, but its rows are still someone's (a warning). Map it, or add `"wallets.*"` to `notPersonal` if the rows say nothing about the person, such as `created_by` on a list of products.
- **Tables that make erasure fail** (since 0.10). `order_items` belongs to a person only through `orders`, so the data map can't hold it. If its foreign key has no `ON DELETE`, deleting the person's orders fails while they have items (a warning). With `ON DELETE CASCADE` the items go too, and there's nothing to report. Add them to your answers to access requests yourself.
- **A data map that points at nothing.** Tables or columns that were renamed or dropped.
- **Erase settings a column can't take.** Erasing a `NOT NULL` column to null, or writing text into a number column. If the whole row should go instead, set [`erase: "rows"`](../erasure/#delete-whole-rows) on the table. See [Erasure](../erasure/).
- **Foreign keys that break a legal hold.** Account deletion deletes the person's rows but keeps held ones, like invoices kept for GST. A foreign key from the held table to the users table defeats that:
  - `ON DELETE CASCADE` deletes the invoices with the account (an error).
  - `SET NULL` on the subject column loses whose invoices they are (an error).
  - `RESTRICT`, Prisma's default for a required relation, makes the deletion fail (a warning).

  Keep the link as a plain, indexed column instead.
- **Rows that lose their link before they're erased** (since 0.9.1). With `SET NULL` on the subject column, deleting the account clears whose rows they are. dpdp-kit erases them first, but not when they wait longer than the account does (`afterWithdrawal`) or when it can't tell which table is the account (a warning).

Columns that describe data rather than hold it, such as `email_verified_at`, `phone_confirmed` and `address_type`, are not flagged. New in 0.8, where the schema gives column types and foreign keys (SQL, Drizzle and Prisma, not Mongoose), two more kinds aren't flagged by their name alone:

- A foreign key to another table's row. `reports.photo_id`, referencing `spot_photos`, is a photo's id, not a photo. A link to a people table is still judged by its name.
- A boolean column, for contact and identity words. `whatsapp_consent` says whether, not what. A boolean named for other kinds of data, such as `upi_linked`, is still flagged.

`birth_date date` and `phone text` are flagged as before. For anything that only looks personal, list it under `notPersonal` in the config:

```ts
notPersonal: ["products.name", "branches.*"], // database table and column names
```

A nested Mongoose field is named by its full path, such as `"leads.profile.phone"`.

### Plain SQL and Supabase

New in 0.8. With no ORM schema, point `--schema` at the SQL instead: one `.sql` file, such as a `pg_dump --schema-only` or `supabase db dump`, or a folder of them, such as `supabase/migrations`. A folder's files are read in name order, the order migration tools run them in. A folder with `.sql` files in it is read as SQL even if it holds code too, so `--schema supabase` never runs your Edge Functions; files under `supabase/functions/` are never imported at all. To read Drizzle tables or Mongoose models from a folder that also holds SQL migrations, point `--schema` at the schema file itself.

It reads `CREATE TABLE` (with `IF NOT EXISTS`, `NOT NULL`, `DEFAULT`, `PRIMARY KEY`, `UNIQUE`, `REFERENCES … ON DELETE`, and table constraints) and the `ALTER TABLE` changes after it: `ADD COLUMN [IF NOT EXISTS]`, `DROP COLUMN`, `RENAME`, `ALTER COLUMN … SET` or `DROP NOT NULL` and `TYPE`, `ADD` and `DROP CONSTRAINT`, and `DROP TABLE`. Everything else is skipped: functions, triggers, policies, `do $$ … $$` blocks, grants, comments and inserts. The SQL is parsed, never run.

Tables in `public` are named without the schema (`profiles`, or `public.profiles` in the data map); tables in other schemas keep it (`billing.invoices`), and so must the data map. Supabase creates `auth.users` and `storage.objects` itself, so they're never in your SQL: a data map table in a schema your SQL doesn't define is left unchecked, while one in `public`, or in a schema your SQL creates, must exist. Account deletion still counts it, so a held table that references `auth.users` with `ON DELETE CASCADE` is caught. A foreign key to a table the SQL doesn't create keeps its name (`auth.users`). Bare names are lowercased, as Postgres does; quoted names keep their case. SQLite and MySQL table definitions are read too.

New in 0.8, psql's `\i` and `\ir` include lines are followed, so a `setup.sql` that runs `\ir ../docs/reference/schema.sql` reads that file at that line. `\ir` is relative to the including file and `\i` to the folder you run the command in. Each file is read once. In a folder, a file that another of its files includes is read where it's included, not again in name order, so `setup.sql` decides the order. Files that include each other stop at the first repeat. An included file that doesn't exist is reported and skipped. Other psql meta-commands, such as `\set` and `\echo`, are skipped.

From code, `checkSchema(config, drizzleSchema(schema))` returns the same issues. `drizzleSchema` comes from `dpdp-kit/drizzle`, `prismaSchema(text)` from `dpdp-kit/prisma`, `mongooseSchema(models)` from `dpdp-kit/mongodb`, and `sqlSchema(text)` from `dpdp-kit`. Mongoose models are tables named after their collections, with the model name as a key; nested fields are paths like `profile.phone`, and `id` means `_id`.

With Prisma, the data map can use model and field names or the database's: `table: "User"` and `table: "users"` both work for a model with `@@map("users")`, and so do `phoneNumber` and `phone_number` for a field with `@map("phone_number")`. The same goes for `notPersonal`.

> Matching is by column name, so it can't see personal data hidden inside a JSON column or a vaguely named field, such as a `balance`. Review those by hand.

## In GitHub Actions

Add the audit to any workflow (it's on the [GitHub Marketplace](https://github.com/marketplace/actions/dpdp-kit-audit) as DPDP Kit Audit). Problems show up as annotations on the pull request, plus a summary on the run page:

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
      - run: npm ci                       # so your config can import dpdp-kit
      - uses: yogesh2902/dpdp-kit@v0
        with:
          schema: src/db/schema.ts        # optional: Drizzle, prisma/schema.prisma, Mongoose models or SQL (supabase/migrations)
          # config: dpdp.config.ts        # default: found automatically
          # strict: true                  # fail on warnings too
          # check: all                    # also check what deleting an account does (0.10)
          # working-directory: apps/api   # for monorepos
```

No config yet? Start with the [deletion check](#check-what-deleting-an-account-does) alone. For SQL and Prisma schemas you don't even need to install anything:

```yaml
      - uses: actions/checkout@v4
      - uses: yogesh2902/dpdp-kit@v0
        with:
          check: deletion
          schema: supabase/migrations     # optional: found automatically in the usual places
          # strict: true                  # fail when there's a problem; by default it only warns
```

`@v0` follows the latest 0.x release; to pin one, use its tag, e.g. `yogesh2902/dpdp-kit@v0.4.0` (each release is on the [releases page](https://github.com/yogesh2902/dpdp-kit/releases)). The Action runs the dpdp-kit your project installed, falling back to `npx dpdp-kit@latest`. It sets `errors` and `warnings` outputs, and `problems` when the deletion check ran. `check: deletion` and `check: all` need dpdp-kit 0.10. Annotations need dpdp-kit 0.2.0 or later; with 0.1.x the check still runs and fails the build, without annotations.

## Other CI systems

`npx dpdp-kit audit --format github` prints the same annotation lines anywhere, and so does `check-deletion --format github`. In any other CI, the plain `audit` command and its exit code are enough to fail a build.
