# Changelog

## 0.10.0

**Will deleting an account really work, and did it?** `npx dpdp-kit check-deletion` answers the first from your schema, with no config. `retention.run({ verify: true })` answers the second: it looks for what's left of the person, and saves the result.

### Added

- **`dpdp-kit check-deletion` shows what your database does when a person's account is deleted.** It reads your Drizzle, Prisma or SQL schema and lists foreign keys that make the deletion fail (`RESTRICT`, or no `ON DELETE` at all), personal data that stays behind (`ON DELETE SET NULL` next to a copied name), other people's rows that `CASCADE` may take too, and rows with no foreign key. It changes nothing and needs no install. `--strict` exits 1 when there's a problem. It can't see your code, so rows you already erase first are listed too. From code: `checkDeletion(schema)`. For Supabase, it also finds SQL functions that delete from `storage.objects`, which [Supabase now refuses](https://github.com/supabase/storage/blob/master/migrations/tenant/0055-prevent-direct-deletes.sql), so the account isn't deleted either, and says that files in Storage stay. [Docs](https://dpdp-kit.js.org/docs/audit/#check-what-deleting-an-account-does).
- **`audit --schema` warns about tables whose rows belong to a person but aren't in the data map**, such as `wallets` with `user_id` and `balance` (`unmapped-linked-table`). Without this, a table added later went missing from access and erasure requests. Map it, or add `"wallets.*"` to `notPersonal`. The warning doesn't fail `--strict` in 0.10.
- **Proof after deletion.** `retention.run({ verify: true })` (or `daily({ verify: true })`) follows each account deletion with a search of the data map's tables and files for what's left, including copies of the person's name or email in rows that no longer say whose they are. The result is in `checks`, and one line of it is saved in the `note` of the account's task. `erasure.verify(subjectId)` runs the search at any time. Results name fields and count rows; they never hold the data. It's off unless you ask, because it can be slow on large tables. No database migration. [Docs](https://dpdp-kit.js.org/docs/erasure/#prove-nothing-is-left).
- **The GitHub Action can run `check-deletion` on pull requests**, with no config: `check: deletion`, or `check: all` for both. The default is still the audit alone. `check-deletion --format github` prints the annotations anywhere else. [Docs](https://dpdp-kit.js.org/docs/audit/#in-github-actions).
- **The login code tables of better-auth and Auth.js are recognised.** Their `identifier` column holds the email address or phone number a code was sent to, though its name doesn't say so. `check-deletion`, `init` and `audit --schema` (a warning) now do.
- **`audit --schema` warns when an unmapped table makes erasure fail** (`indirect-rows-block-erase`): `order_items` pointing at `orders` with no `ON DELETE`, so a person's orders can't be deleted. `init` lists tables that belong to a person only through another one.

### Fixed

- **`init` maps rows that several people share once per person.** A game with `white_user_id`, `white_name`, `black_user_id` and `black_name` became one entry for the white player: deleting them deleted the opponent's game, and the black player's name was never erased. Now it's `games_white` and `games_black`, each erasing its own player's columns and keeping the row. The same goes for `reviewed_by_name` next to `reviewed_by`. If the column names don't say whose they are, or `ON DELETE CASCADE` deletes the row anyway, it's still one entry with a TODO. [Docs](https://dpdp-kit.js.org/docs/erasure/#rows-two-people-share).
- **`npx dpdp-kit init` reads a Drizzle schema before dpdp-kit is installed.** It used to say `drizzle-orm` was missing when it wasn't.
- `audit --schema` no longer reports `held-rows-cascade` when another entry for the same table says its rows go with that person.

### Upgrading from 0.9.3

There's no database migration, and code that uses dpdp-kit doesn't need to change.

- **`audit --strict` now fails on the warnings added in 0.9**, as 0.9 announced: `erasure-link-lost`, and unmapped `username` and `nickname` columns. Without `--strict` they're still warnings.
- Expect new `unmapped-linked-table` and `indirect-rows-block-erase` warnings, and one for a login code table's `identifier`. They don't fail `--strict` until 0.11.
- If you started your config with `init`, look for a table with two people in it that's mapped once, or run `npx dpdp-kit init --stdout` to see the new draft; your config isn't touched.

## 0.9.3

**If you started your config with `init`, check what it left out.** Tables that belong to a person could be missing from the draft, and so from their access and erasure requests.

### Fixed

- **`init` no longer leaves out tables that belong to a person when no column name in them looks personal**, such as `wallets` with `user_id` and `balance`. It skipped them without a word, so the draft could look complete when it wasn't, and those rows would be missing from access and erasure requests. Now a TODO lists each one, with the column that says whose rows they are and what else it holds, and the command names them when it finishes. If you started your config with `init`, run `npx dpdp-kit init --stdout` to see what it left out; your config isn't touched. [Docs](https://dpdp-kit.js.org/docs/audit/#start-with-init).

### Upgrading from 0.9.2

There's no database migration and no change to the API. Only `init` changed, so an existing config keeps working as it is.

## 0.9.2

**Upgrade if people can still use your app while their account is being deleted.** A row they wrote in that time, such as a game, could keep their data after the account was gone.

### Fixed

- **Rows a person writes while their account is being deleted are erased too.** The person's other tables were erased before the account, but a row written between the two, such as a game played while the account's deletion was retried, lost its link with the account (`ON DELETE SET NULL`) and kept their data. Now `retention.run()` erases those tables once more just before it deletes the account. Once someone asks to delete their account, stop them using it, since a row written in the last moment can still slip through. [Docs](https://dpdp-kit.js.org/docs/erasure/#carrying-it-out).

### Upgrading from 0.9.1

There's no database migration and no change to the API. Each account deletion now erases the person's other tables a second time, just before the account, so expect those updates in your database logs.

## 0.9.1

**Upgrade if your tables link to the account with `ON DELETE SET NULL`.** Deleting an account could leave the person's data in those tables and still report it erased.

### Fixed

- **Deleting an account no longer leaves the person's data in tables linked with `ON DELETE SET NULL`.** The account's row could be deleted first, which cleared whose the other rows were. The erasure of those rows then changed nothing and was still reported as `done`. Now `retention.run()` erases the person's other rows first and the account last, also with a batch `limit`, several servers, or a table that fails and is retried. [Docs](https://dpdp-kit.js.org/docs/erasure/#carrying-it-out).
- **`init` and `audit --schema` notice `username` and `nickname` columns.** They're warnings, since `smtp_username` is a setting. `init` gives each erased username its own placeholder, as such columns are often `UNIQUE`.

### Added

- **`audit --schema` warns when rows lose their link before they're erased**: `ON DELETE SET NULL` on the subject column, where the rows wait longer than the account or the data map doesn't show which table is the account. `held-link-lost` is no longer reported for a legal hold that ends by the time the account goes.
- A guide to [rows two people share](https://dpdp-kit.js.org/docs/erasure/#rows-two-people-share), such as a game or a chat message, and `init` points to it.

### Upgrading from 0.9.0

There's no database migration. The new warnings don't fail `--strict` in 0.9.

- **Check for accounts deleted with 0.9.0 or earlier.** If a table in your data map links to the account with `ON DELETE SET NULL`, look for rows where that column is `NULL`: they may still hold the person's data, and dpdp-kit can't find them by person any more.
- **Rows that survived by accident are now deleted with the account**, as the data map says. If they're someone else's too, [keep them](https://dpdp-kit.js.org/docs/erasure/#rows-two-people-share).

## 0.9.0

**Complete erasure.** A person's uploads in Supabase Storage or S3 are now erased with their data, and tables such as ratings or blocks can lose whole rows when their purpose ends. The runtime also works in Supabase Edge Functions. And a fix worth upgrading for: someone who withdrew consent and then consented again could still have their data erased when the old date came.

### Added

- **`erase: "rows"` on a table deletes the person's rows when no purpose is left for them**, after a withdrawal, an objection or inactivity too. It's for tables whose rows mean nothing without the person, such as ratings, blocks or push tokens, and their `NOT NULL` columns then need no `erase` value. While a purpose still needs a field, the row stays and only the other fields are erased. `audit --schema` follows the same rule, and suggests the setting where a `NOT NULL` column would fail. The evidence report says which tables have it. The default, `"fields"`, is what 0.8 did. [Docs](https://dpdp-kit.js.org/docs/erasure/#delete-whole-rows).
- **Files in storage are erased with the person's data.** List people's folders in Supabase Storage or S3 under `files` in the config, and pass `files: supabaseFiles(client)` (`dpdp-kit/supabase`) or `files: s3Files(client)` (`dpdp-kit/s3`) to `createDpdp`. They're deleted when no purpose is left, with the same waits, legal holds and re-consent checks as rows, and in S3 every version goes, not only the latest. The notice, access summaries, the privacy centre, the access log, breach records and the evidence report show them too. The audit refuses a path that could match another person's files. [Docs](https://dpdp-kit.js.org/docs/files/).
- **The runtime works in Supabase Edge Functions and Deno.** CI runs the built package in Supabase's Edge Runtime. Before, it didn't load there: the build dropped the `node:` prefix from imports, and events and `dpdp-kit/protect` used globals that only Node.js has. The [Supabase guide](https://dpdp-kit.js.org/docs/supabase/#8-edge-functions) has a function for the daily upkeep.
- The privacy centre's labels add `fileCount`, for `<MyData>`.

### Fixed

- **Consenting again stops the erasure an earlier withdrawal scheduled.** Erasure waits for `minimumRetention`, often a year (Rule 8(3)). If the person consented again in that time, 0.8 and earlier still erased their data when the date came, and called the processor's `erase` hook. Now `consent.grant()` cancels those tasks, and `retention.run()` checks each withdrawal and objection task against the purposes that apply when it runs, so tasks already in your database are covered too. A later withdrawal counts its own period. The `consent.granted` event adds `cancelled`.
- **A legal hold with `then: "delete"` no longer deletes rows that another purpose still needs** when it was a withdrawal or an objection that started it: only the fields no purpose needs are erased.

### Upgrading from 0.8.x

Most apps need no change, and there's no database migration.

- **Erasure already scheduled is checked too.** After upgrading, `retention.run()` cancels a withdrawal's task if the person has consented again since. Data already erased stays erased.
- **`audit --schema` errors on `NOT NULL` columns** may now have a better answer: `erase: "rows"` on the table.
- **TypeScript:** `TaskKind` adds `"delete-files"`, so an exhaustive `switch` needs the new case. `Labels` for the React and React Native screens adds `fileCount`, which you need only if you pass a complete `Labels` object. The `labels` prop still takes only the ones you change.
- **Upgrade every server before adding `files`.** Servers on 0.8 share the task list but can't carry out `delete-files` tasks.

## 0.8.0

**Supabase and plain SQL, and adults-only services.** `audit --schema` and `init` read `.sql` files, such as a Supabase migrations folder, so apps without an ORM get the same schema checks and starter config, and a new [Supabase guide](https://dpdp-kit.js.org/docs/supabase/) covers `auth.users`, Storage and the Data API. `adultsOnly` is for services that turn away anyone under 18. The docs were checked against the Gazette texts of the Act and the Rules. A 0.7 app that changes nothing keeps working, with one deliberate change: the warnings added in 0.7 now fail `--strict`, as 0.7 announced.

### Added

- **`inactivity.countFrom`**: the earliest day the inactivity period counts from. Default `"2027-05-13"`, when Rule 8 comes into force; set `"2025-11-13"` if your lawyer reads the Third Schedule's "commencement" as the day the Rules were published. The audit errors (`invalid-inactivity-start`) on anything that isn't a day between the two. `RULES_PUBLISHED` is exported next to `RULES_COMMENCE`.
- **`--schema` reads plain SQL**: a `.sql` file, or a folder of them read in name order, such as `supabase/migrations` or a `supabase db dump`. `audit --schema` checks it like the other schemas (unmapped personal columns, map entries that no longer exist, erase settings a column can't take, foreign keys that break a legal hold), and `init` writes a config from it. It reads `CREATE TABLE` and the `ALTER TABLE` changes after it (`ADD COLUMN [IF NOT EXISTS]`, `DROP COLUMN`, `RENAME`, `SET` / `DROP NOT NULL`, `TYPE`, `ADD` / `DROP CONSTRAINT`) and `DROP TABLE`, and skips functions, policies, triggers, `do $$` blocks and comments. Tables outside `public` keep their schema in the name (`billing.invoices`). Tables in a schema the SQL doesn't define, such as Supabase's `auth.users` and `storage.objects`, aren't looked for, but still count for account deletion in the legal-hold check. A folder with `.sql` files is read as SQL even if it holds code, and nothing under `supabase/functions/` is ever imported, so `--schema supabase` never runs Edge Functions. `sqlSchema(text)` is exported for use from code.
- **`dpdp-kit init` finds Supabase projects** (`supabase/schemas/`, then `supabase/migrations/`, then `.sql` files in `supabase/`), and takes a foreign key to a people table outside the schema, such as `profiles.id` referencing `auth.users`, as whose rows they are.
- **`adultsOnly: { note }`** for a service that refuses anyone under 18: it clears `children-config-missing` for a date of birth collected only to turn children away, the evidence report says the service refuses children and how (citing Fourth Schedule item B6), and recording a child's age status or a guardian's consent throws `adults-only`. The audit errors on an empty `note` (`adults-only-note-missing`) and on `adultsOnly` with `children` (`children-adults-only-conflict`). It doesn't touch `dpdp_subjects`.
- **The evidence report lists people with no age status recorded** under "What needs attention" when `children` is set: they are treated as adults, which is dpdp-kit's default, not a legal position.
- **A Supabase guide** ([dpdp-kit.js.org/docs/supabase](https://dpdp-kit.js.org/docs/supabase/)): a config from your migrations, mapping `auth.users`, the audit in CI, Supabase as a Data Processor, row-level security as access control, erasing files in Storage with a processor hook, the runtime over a Postgres connection, and keeping dpdp-kit's tables out of the Data API.
- **`init` follows foreign keys to find whose rows they are.** A table whose primary key references a people table's (`profiles.id` → `auth.users`, then `private_profiles.id` → `profiles.id`) is a people table too, and any column whose foreign key points at one marks whose rows they are, whatever its name: `spots.created_by`, `spot_fixes.sent_by`. With several such columns, one named for a person (`user_id`, `person`) wins, then the primary key, and a TODO says to check it (`reports.user_id` and `reporter_id`).
- **`init` on a schema that references Supabase's `auth.users`** adds a commented example mapping its sign-in `email` and `phone`, which the audit can't see because your SQL doesn't create that table.
- **psql `\i` and `\ir` include lines are followed** when reading SQL (`\ir` relative to the including file). Each file is read once: in a folder, a file another one includes is read where it's included, not again in name order, and include cycles stop at the first repeat. A missing included file is reported and skipped. Other meta-commands (`\set`, `\echo`) are skipped.
- `SchemaColumn.primaryKey` and `SchemaReference.targetColumns`, from `sqlSchema()`, `drizzleSchema()` and `prismaSchema()`.

### Changed

- **The warnings added in 0.7 now fail `--strict`**, as 0.7 announced: `children-config-missing`, `child-tracking-undeclared`, `child-legitimate-use`, `child-exemption-note-missing` and `inactivity-keep-empty`. Without `--strict` they are still warnings.
- **Docs checked against the Gazette texts of the Act and the Rules** by Nidhi Bharti. Corrected: cross-border transfers (Section 16 restricts by notification), consent conditions (Section 6(1)), when the Act applies (Section 3), Rule 8(3) (a one-year minimum, then erasure), and how long consent records are kept. "Who does what" marks proof of consent, erasure and access logs as shared, adds missing citations (Sections 8(1), 8(4), 8(8), 8(11), Rule 9, Rule 13), and the homepage says penalties are maximums imposed only for significant breaches after an inquiry. Choices dpdp-kit makes where the law is silent or ambiguous (inactivity start, coming of age, no age recorded, children and legitimate uses) are labelled as its reading.
- **Legal sources**: the corrigendum G.S.R. 892(E) corrects Rule 13(5) and Rule 23(1), not Rules 11 and 19 as the docs said. The Hindi corrigendum G.S.R. 113(E) (5 February 2026) and the Removal of Difficulties Order, 2026 (S.O. 5458(E), 6 October 2026: editorial changes to Sections 9(1) and 10(2)(c)(ii)) are listed; neither changes what dpdp-kit does.
- `DpdpErrorCode` adds `"adults-only"`: an exhaustive `switch` over it needs the new case.
- **`--schema` on a folder that holds both `.sql` files and TypeScript or JavaScript** reads the SQL, where 0.7 imported the modules as a Drizzle schema. It says so, and how to read the modules instead: point `--schema` at the schema file.
- The Fourth Schedule item A4 description follows the Rules' wording: an individual in whose care children in a crèche or child day care centre are entrusted.
- **The drift check and `init` no longer flag link columns or boolean columns by name alone**, where the schema gives types and foreign keys (SQL, Drizzle, Prisma). A foreign key to another table's row (`reports.photo_id` → `spot_photos`) isn't flagged by the word in its name; a link to a people table still is. A boolean column isn't flagged as contact or identity data (`whatsapp_consent`); other categories still are. `birth_date date` and `phone text` are flagged as before.

### Fixed

- **A data map table with a schema, such as `table: "auth.users"` or `"billing.invoices"`, works at runtime.** `postgresData`, `prismaData`, `drizzleData`, `mysqlData` and `sqliteData` quoted the whole name as one identifier (`"auth.users"`), so the database looked for a table named that and failed with "relation does not exist", breaking access summaries, corrections, erasure and account deletion for that table. Each part is now quoted on its own: `"auth"."users"`, `` `shop`.`orders` ``. A name already quoted the same way still works, and a table whose name has a dot in it is written quoted: `'"my.table"'`.

### Upgrading from 0.7.x

1. **Nothing to do** if you don't run `audit --strict`, or your audit has none of the five warnings above. No storage changes: no new tables or columns.
2. **`audit --strict` in CI** fails on those five warnings now. Fix them, or run without `--strict` until you do. A date of birth collected only to refuse children is the usual source of `children-config-missing`: add `adultsOnly: { note }`.
3. **`--schema` pointed at a folder with both `.sql` files and code** reads the SQL now. To read a Drizzle or Mongoose schema there, point `--schema` at the schema file.
4. **Types**: an exhaustive `switch` over `DpdpErrorCode` needs `"adults-only"`.

## 0.7.0

**A starter config in one command, children's data and inactivity erasure.** `npx dpdp-kit init` reads your schema and writes `dpdp.config.ts`. Section 9 (children and people with a lawful guardian, Rules 10 to 12) and Rule 8(1)–(2) (inactivity erasure) are built in; both apply from 13 May 2027. A 0.6 app that changes nothing keeps working: everything new is opt-in, and the new audit warnings don't fail `--strict` until 0.8.

### Added

- **`dpdp-kit init`**: reads your Prisma, Drizzle or Mongoose schema (found on its own, or `--schema`) and writes a starter `dpdp.config.ts`, with each personal-looking column mapped, whose rows they are, and erase settings the columns accept. The result passes the audit with no errors; TODOs mark what to check. `--out`, `--stdout`, `--force`; it won't overwrite a config.
- **`--schema` takes a folder of Drizzle schema files**, and `notPersonal` names nested Mongoose paths.
- **Children's data (Section 9, Rules 10 to 12)**, with `children` in the config:
  - `dpdp.guardians`: `setAge()` (`"child"` until `adultOn`, `"adult"`, or `"guarded-adult"` for a person with disability who has a lawful guardian), `link()`, `verify()` through your `verifyGuardian` hook (Rule 10: the parent is an identifiable adult; Rule 11: the guardian was appointed), `status()`, `wards()`.
  - A guardian consents with `consent.grant(wardId, purposes, { guardian })`. Their identity and how they were checked go into the consent record as `dpdp:*` evidence keys, so the hash chain covers them. A child's own consent doesn't count; only the guardian linked and verified now does.
  - Purposes declare `tracking` (`"tracking"`, `"behavioural-monitoring"`, `"targeted-advertising"`): Section 9(3) refuses them for children, even with a parent's consent. `childExempt` marks a Fourth Schedule exemption, with the item and how you limit it.
  - `consent.check()` says why a purpose is refused: `not-granted`, `objected`, `guardian-required` or `child-barred`. Guards answer 403 with the reason.
  - Coming of age in `daily()` (`children.cameOfAge`, `subject.came-of-age`); guardian events; a section in the evidence report.
  - HTTP: `GET` and `POST /age`, `GET /wards`, `POST /wards/:id/verify`, `POST /wards/:id/consents` and `/consents/withdraw`. Client: `age()`, `declareAge()`, `wards()`, `verifyWard()`, `grantForWard()`, `withdrawForWard()`.
  - React and React Native: `<AgeQuestion>` (only the day someone turns 18 is sent, never the birth date), `<GuardianConsent>`, `<ConsentNotice ward>`, `useAge()`, `useWards()`.
- **Inactivity erasure (Rule 8(1)–(2), Third Schedule)**, with `inactivity` in the config (`class`, `keep`, `after` default `"3y"`, `warnBefore` default `"7d"`):
  - `dpdp.activity.touch()` and `import()`; activity is also recorded for the person's own accepted actions and signed-in HTTP routes, and never blocks them (`onActivityError`).
  - `dpdp.inactivity.pending()` lists the warnings due, each with a drafted notice (and `sendTo`, the guardian, for a ward); you send them and call `markWarned()`. `status()` for one person.
  - `daily()` schedules erasure of every purpose's fields except `keep`, never before the period ends and never without a recorded warning 48 hours earlier. The consents to those purposes end, recorded as a withdrawal by dpdp-kit. Someone who comes back stops it, even if a cancellation failed halfway.
  - Events `inactivity.scheduled` and `inactivity.cancelled`; a section in the evidence report, with a gap for overdue warnings.
- **Audit**: `children-config-missing`, `child-tracking-undeclared`, `child-legitimate-use`, `child-exemption-note-missing`, `inactivity-keep-empty` (warnings, from 0.7); `invalid-tracking`, `invalid-child-exemption`, `child-exemption-class-mismatch`, `invalid-inactivity-class`, `inactivity-period-too-long`, `inactivity-warning-too-short`, `inactivity-warning-too-long` (errors, only for the new settings).
- **Storage**: one new table, `dpdp_subjects`, for every store (`SubjectStore`), used only with `children` or `inactivity`.

### Changed

- `ErasureReason` adds `"inactivity"`, and processor hooks may receive it (only with `inactivity`).
- `consent.has()` is `check().allowed`. With `children`, `consent.active()` lists only the purposes that count.
- Evidence keys starting `dpdp:` are dpdp-kit's own: passing one throws `reserved-evidence-key`.
- `erasure.deleteAccount()` also removes the person's `dpdp_subjects` row.
- `DailyReport` adds `inactivity` and `children`, and their step names in `skipped` and `errors`.
- **CLI**: every command has `--help`, and an unknown option, a stray argument or an option missing its value now fails with exit 1 instead of being ignored.
- **MongoDB**: the store creates `dpdp_subjects` only when a subject method is first used; `createMongoIndexes(db, { subjects: false })` leaves it out.

### Upgrading from 0.6.x

1. **Nothing to do** if you don't use the new features. The SQL stores never query `dpdp_subjects` then.
2. **To use children's data or inactivity erasure**, add the table: `MIGRATE_0_6_DDL` (Postgres, from `dpdp-kit/postgres` or `dpdp-kit/drizzle`) or `subjects` in your Drizzle schema; the `DpdpSubject` model from `PRISMA_MODELS`; the `dpdp_subjects` statement in `MYSQL_DDL`; `SQLITE_DDL` again. MongoDB needs nothing. See [Storage](https://dpdp-kit.js.org/docs/storage/).
3. **`export *` from `dpdp-kit/drizzle`** now includes `subjects`, so drizzle-kit generates a migration for it.
4. **Types**: an exhaustive `switch` over `ErasureReason`, `DpdpErrorCode` or `DailyReport` steps needs the new cases; a hand-written `DpdpClient`, a full `Labels` object, or a mock typed as `Dpdp` needs the new members.
5. **Evidence keys** starting `dpdp:` must be renamed.
6. **CI scripts** that pass a misspelt or unknown option to `dpdp-kit` now fail: fix the option.

## 0.6.1

**Easier to find on npm.** More `keywords` in `package.json`: the stacks dpdp-kit supports (Express, Next.js, NestJS, Fastify, Hono, React, React Native, Expo, MySQL, SQLite, TypeScript) and the terms people search for (Aadhaar, PII, personal data, consent management, privacy notice, audit, CLI, GitHub Action). No changes to the library.

## 0.6.0

**From the database to the consent screen.** A ready-made consent screen and privacy centre for React, Next.js and React Native, a typed client for the HTTP API, and stores on SQLite and MySQL. A 0.5 app that changes nothing keeps working; the one deliberate change is that warnings added in 0.5 now fail `--strict`, as 0.5 announced.

### Added

- **`dpdp-kit/client`**: a typed client for the HTTP API, one method per route (`notice`, `languages`, `consents`, `grant`, `withdraw`, `object`, `liftObjection`, `data`, `requests`, `openRequest`, `nominees`, `nominate`, `revokeNominee`, and `admin.*`). Errors throw `DpdpClientError { status, code }`. `headers` (for a mobile app's Bearer token) and `credentials` (cookies on another origin). It imports types only: 4 KB, nothing from Node.js.
- **`dpdp-kit/react`**, for React and the Next.js App Router (marked `"use client"`):
  - `<ConsentNotice>`: the notice's own text (what the server saves as proof) in the person's language, a switch per purpose with **every switch off to start**, and "Accept selected" and "Reject all" alike. The grant is recorded with the notice's version.
  - `<PrivacyCentre>` with `<ConsentSettings>` (each consent purpose in the notice's words with the full notice beside it, Section 5(1); objecting to a Section 7(a) use asks for confirmation), `<MyData>` (with a JSON download), `<Requests>`, `<Nominees>` and `<HowToReachUs>`, each usable alone.
  - Hooks: `DpdpProvider`, `useConsents` (changes show at once and are undone if refused), `useNotice`, `useNoticeLanguages`, `useMyData`, `useRequests`, `useNominees`, `useRights`, `useDpdpClient`.
  - Unstyled semantic HTML with `dpdp-*` classes, `role="switch"` and live regions, checked with axe-core; all text in `labels`. Optional `dpdp-kit/react/styles.css`: no specificity (`:where()`), custom properties, dark mode with `data-dpdp-theme="dark" | "auto"`.
- **`dpdp-kit/react-native`**: the same screens from `View`, `Text`, `Switch`, `Pressable` and `TextInput`, on the same hooks; `theme` (`light`, `dark`, `auto`), `colors`, `labels`; VoiceOver and TalkBack labels; a share sheet for the data copy.
- **`dpdp-kit/sqlite`**: `sqliteStore` and `sqliteData` for `node:sqlite`, better-sqlite3, libsql/Turso or any query function. `SQLITE_DDL` is `DPDP_DDL` with timestamps as UTC text and JSON as text.
- **`dpdp-kit/mysql`**: `mysqlStore` and `mysqlData` for MySQL 8 through mysql2 or Prisma. `MYSQL_DDL` uses `JSON` and `DATETIME(3)` in UTC, read back as text so no driver or server time zone shifts them (tested on a server in IST).
- **HTTP API**: `GET /notice/languages`; `channel` can be a function of the request (record `"ios"` or `"android"` from your mobile app); the response types (`ConsentsResponse`, `PersonRequest`, …) are exported and the handler is checked against them.
- **Data summaries** carry each field's `label`, so people see "Mobile number" rather than "phone".
- **Examples**: `examples/next-app` (Next.js App Router on SQLite, with the consent screen and privacy centre; the year-long journey runs against it in CI) and `examples/expo-app` (the React Native screens, calling the Next.js example with a Bearer token).
- **A store contract suite** runs the same tests for every store method on every built-in store: memory, Postgres three ways, MongoDB, SQLite and MySQL.

### Upgrading from 0.5.x

1. **`--strict`**: the warnings added in 0.5 (`legitimate-use-clause-missing`, `rights-how-missing`, `processor-countries-missing`, `foreign-state-transfer`, `notice-label-missing`) now fail `dpdp-kit audit --strict`. Set `legitimateUse` on each legitimate use, `rights.how`, `countries` on each processor and field `label`s, or run without `--strict`.
2. **Nothing else to do.** The new entry points are opt-in. `react` and `react-native` are optional peer dependencies; SQLite and MySQL users create the tables with `SQLITE_DDL` or `MYSQL_DDL`.
3. **Custom stores** can be checked against the contract tests in `test/store-contract.test.ts` in the repository.

## 0.5.1

**Dual licence.** dpdp-kit is now available under MIT or Apache-2.0, at your option (`LICENSE-MIT`, `LICENSE-APACHE`). Apache-2.0 adds an explicit patent grant. Versions up to 0.5.0 remain MIT. No changes to the library.

## 0.5.0

**Notices, objections, complete rights requests, transfers, an HTTP API and an evidence report.** A 0.4 app that changes nothing keeps working: everything new is opt-in, and new audit warnings don't fail `--strict` until 0.6.

### Added

- **Privacy notices** (Section 5, Rule 3), with `notice` in the config:
  - `dpdp.notice.build()` / `show()` build the notice from the config: each consent purpose with its description, the itemised data (`label` on fields), the links Rule 3(c) requires and how to complain to the Board.
  - English is built in; other languages come from `notice.translations`, which you supply. The audit checks each translation is complete.
  - Each notice is versioned by its content, per language and kind (`"consent"` or `"existing-users"`), and saved the first time it's shown (`dpdp_privacy_notices`), as proof under Section 6(10). Reusing a version label for different text throws `notice-version-conflict`.
  - `consent.grant()` records the version and language shown, when `config.notice` is set and you don't pass a `noticeVersion`.
- **Objections** (Section 7(a)): `legitimateUse: "7(a)"` … `"7(i)"` on legitimate-use purposes.
  - `consent.object()` and `consent.liftObjection()` add `object` and `lift-objection` events to the same hash chain.
  - `has()` is false for an objected 7(a) purpose; guards answer `reason: "objected"`; `access.review()` reports `objected` reads; `rights.summary()` lists `objections`.
  - An objection plans erasure like a withdrawal (fields, never rows). Lifting it cancels the tasks it scheduled that haven't run (new task status `cancelled`).
- **Rights requests, completed** (Sections 11 to 14, Rule 14):
  - `rights.correct(requestId, { "users.phone": "…" }, { where })` writes a correction through the new optional `DataAccess.updateFields` (all built-in data access have it) and records which fields changed, never the values.
  - `rights.verifyIdentity()` records the identity check; `rights: { verify: "required" }` makes summaries, erasure and corrections for a request wait for it.
  - `rights.acknowledgement()` gives the reference, due date and contact to send; `rights.how()` and `rights.how` / `rights.identifiers` in the config publish Rule 14(1) information.
  - `rights.nominate()`, `nominees()` and `revokeNominee()` (Section 14). `resolve`, `reject`, `erase` and `correct` take `by`, recorded in the history.
  - New events: `rights.verified`, `rights.corrected`, `rights.nominated`.
- **Cross-border transfers** (Section 16, Rule 15): `countries` and `foreignState` on processors, and `transfers: { restricted, keepInIndia }`. The audit errors on a processor in a restricted country, or abroad for a purpose that must stay in India. `rights.summary().sharedWith` lists countries.
- **HTTP API** for a privacy centre, a consent screen or a mobile app: `dpdpRouter` (`dpdp-kit/express`), `dpdpRoutes` (`dpdp-kit/hono`) and `createHandlers` (new `dpdp-kit/next`, Web `Request`/`Response` only), over `handle()`.
  - Routes for the notice, consents, objections, the person's data, rights requests and nominees, plus optional `/admin` routes for your privacy team.
  - The person comes only from your authentication; POST must be JSON; bodies are limited; `limitWrites` can refuse floods; errors answer `{ error: code }` only. Paths it doesn't serve go on to your own handlers.
- **Evidence report**: `dpdp.evidence({ from, to })` and `formatEvidence()`: the data map, processors and countries, Rule 6 safeguards, Rule 14 information, notices shown, consent counts, rights requests, erasure, the access review and breaches, ending with what needs attention. The built-in stores count consent events and tasks in the database. `npx dpdp-kit evidence` writes the config-only parts.
- **New audit checks**: errors for invalid clauses, countries, notice links, descriptions and translations (only when you use those settings); warnings `legitimate-use-clause-missing`, `rights-how-missing`, `processor-countries-missing`, `foreign-state-transfer` and `notice-label-missing`. Warnings new in 0.5 are reported but don't fail `--strict` until 0.6 (`Issue.since`).
- **Releases from GitHub Actions** with npm provenance.

### Upgrading from 0.4.x

1. **Storage.**
   - Plain SQL or Drizzle tables from `DPDP_DDL`: run `MIGRATE_0_5_DDL` once (from `dpdp-kit/postgres` or `dpdp-kit/drizzle`). It lets the consent table accept objections and creates `dpdp_privacy_notices`. It's safe to run twice. Drizzle users can instead add `privacyNotices` to their schema and generate a migration.
   - Prisma: add the new `DpdpPrivacyNotice` model from `PRISMA_MODELS` and run `prisma migrate dev`.
   - MongoDB: nothing to do.
2. **Types that grew.** `ConsentAction` adds `"object" | "lift-objection"`, `ErasureReason` adds `"objection"`, `TaskStatus` adds `"cancelled"`, and there are new events and error codes. A `switch` that lists every case needs the new ones. `consent.history()` now includes objections when there are any.
3. **Guards** may answer `{ error: "consent_required", reason: "objected" }` for a 7(a) purpose the person objected to.
4. **`rights.erase({ requestId })`** now needs an open `erasure` request for that person, checked before anything is scheduled. `summary(subjectId, { requestId })` checks that the request is the person's and open. With `verify: "required"`, both also need the identity check.
5. **Custom stores and data access.** `NoticeStore`, `StatsStore` and `DataAccess.updateFields` are optional: without them, saved notices, database counts in the evidence report and corrections aren't available, and everything else works.
6. **Audit.** Run `npx dpdp-kit audit` and fill in what the new warnings ask for (`legitimateUse` on each legitimate use, `rights.how`, `countries` on processors) before 0.6, when they start failing `--strict`.

## 0.4.1

The GitHub Action's description is now short enough for the GitHub Marketplace (under 125 characters), so this release can be listed there. No changes to the library.

## 0.4.0

**Prisma, MongoDB and Mongoose, and breach records (Section 8(6), Rule 7).** dpdp-kit now runs on the database you already have, and it records a personal data breach against the Board's 72-hour deadline.

### Added

- **Breach records** (Section 8(6), Rule 7): `dpdp.breach.open()` starts the 72-hour clock from when you became aware.
  - Record who is affected (`addAffected`), or everyone a compromised account read (`addAffectedFromAccessLog`).
  - `notice()` drafts the message to each person, Rule 7(1)(a)–(e), with your DPO as the contact.
  - `markNotified()`, `boardNotified()`, `updateReport()` and `boardReport()` cover the detailed report to the Board, Rule 7(2)(b)(i)–(vi). `reportSent()` records sending it, and `extend()` records the Board's written extension.
  - `status()` says what's left to do. `daily()` includes every open breach.
  - New events: `breach.opened`, `breach.reported` and `breach.closed`.
  - Changes made at the same time are all kept, and a closed breach can't change.
- **`dpdp-kit/prisma`**:
  - `prismaStore(prisma)` keeps consent, requests, tasks, the access log and breaches. `prismaData(prisma, { schema })` reaches your own tables.
  - `prismaSchema(text)` reads `schema.prisma`: models, `@map` and `@@map`, native types, enums and lists.
  - `PRISMA_MODELS` holds dpdp-kit's tables as Prisma models. `prisma migrate diff` finds no difference from `DPDP_DDL`.
  - Works inside `prisma.$transaction` with `prismaStore(tx)`. Tested on Prisma 7 with `@prisma/adapter-pg`.
- **`dpdp-kit/postgres`**: the same store and data access for any client that runs a `$1`-parameterised query: node-postgres, postgres.js, Kysely, Knex. Also exports `DPDP_DDL` without needing `drizzle-orm`.
- **`dpdp-kit/mongodb`**:
  - `mongoStore(db)` keeps dpdp-kit's records in `dpdp_*` collections and creates its indexes itself.
  - `mongoData(db, { schema, ObjectId })` reaches your own collections, including nested fields and fields inside arrays of subdocuments.
  - `mongooseSchema(models)` feeds the drift check.
  - Accepts the driver's `Db`, or `() => mongoose.connection.db` so dpdp can be created before Mongoose connects.
- **`audit --schema` reads Prisma and Mongoose:**
  - `--schema prisma/schema.prisma`, or a folder of `.prisma` files.
  - `--schema src/models.ts` for a file that exports Mongoose models.
  - The data map and `notPersonal` can use model and field names (`User`, `phoneNumber`) as well as the database's names.
- **Foreign keys that break a legal hold** (`audit --schema`, Drizzle and Prisma). A link from a held table, like invoices kept for GST, to the users table:
  - `ON DELETE CASCADE` would delete the invoices with the account: error `held-rows-cascade`.
  - `SET NULL` on the subject column would lose whose they are: error `held-link-lost`.
  - `RESTRICT`, Prisma's default for a required relation, makes the deletion fail: warning `held-rows-block-delete`.
- **A `contact-missing` audit warning** when `fiduciary.dpo` isn't set. Section 8(9) requires publishing it, and every breach notice needs it (Rule 7(1)(e)).
- **Example apps** in `examples/`: the same shop on Express + Prisma + Postgres and on Express + Mongoose + MongoDB. `examples/journey.mjs` takes them through a year: consent, a blocked promo, access logs, a data request, withdrawal, a grievance, deletion, a breach and erasure. CI runs the journey on every change.

### Fixed

- **Timestamps on a server in IST.** Prisma's pg adapter shifts `timestamptz` values by the server's time zone. The SQL store reads timestamps back as UTC text, so consent records, deadlines and summaries are exact on a server set to `Asia/Kolkata`. CI now runs its Postgres in IST.

### Upgrading from 0.3.x

1. **New tables.**
   - Drizzle: add `breaches` and `breachNotices` to your schema and generate a migration, or run `BREACH_DDL`.
   - Prisma: add `PRISMA_MODELS`.
   - MongoDB: nothing to do; the collections are created on first use.
2. **New audit checks.**
   - If you run `dpdp-kit audit --strict`, set `fiduciary.dpo` (your Data Protection Officer, or a contact person, with their business contact) first.
   - With `--schema`, a foreign key from a table with a `legalHold` to a table whose rows account deletion removes is now reported. Keep that link as a plain, indexed column (see the messages).
3. **Custom stores.**
   - Breach records need `BreachStore`. Without it, `dpdp.breach` throws `store-unsupported` and `daily()` skips breaches.
   - `updateBreach` must save only over the version it read, and return `false` otherwise (see `BreachStore`).
   - `AccessLogStore.accessSubjects` is optional and new.

## 0.3.0

**Security safeguards and access logs (Rule 6 of the DPDP Rules)**, plus Fastify and NestJS guards, events, `NOT NULL` erasure and daily upkeep.

### Added

- **Access log** (Rule 6(1)(c), (e)): `dpdp.access.log()`, `list()`, `review()` and `prune()`. Records who accessed whose personal data, for which purpose and which fields; flags fields read for a purpose they aren't held for (or refuses them with `access: { outOfPurpose: "throw" }`). `review()` reports out-of-purpose reads, consent purposes used without consent at the time, and bulk access (`ignoreActors` exempts batch jobs). `prune()` keeps at least a year.
- **`dpdp-kit/protect`** (Rule 6(1)(a)): `createEncryptor` (AES-256-GCM, tamper detection, row-binding context, key rotation), `createTokenizer` (keyed HMAC tokens for lookups), `mask`, `maskPhone`, `maskEmail`, `maskAadhaar`, `maskPan`, `generateKey`.
- **Rule 6 in the config and audit**: `protect` on fields, `contract` on processors, a `security` block (`accessControl`, `backups`, `measures`, `accessLogRetention`). New audit warnings: `unprotected-high-risk-field`, `processor-contract-missing`, `security-measure-missing`; new errors: `access-log-retention-too-short`, `invalid-erase`.
- **`npx dpdp-kit safeguards`**: Rule 6(1)(a)–(g), what's recorded and what's missing; `--strict` fails on gaps.
- **Guards**: `dpdp-kit/fastify` (`requireConsent`, `logAccess` as `preHandler` hooks) and `dpdp-kit/nestjs` (`consentGuard`, `accessLogGuard`), plus `logAccess` for Express and Hono.
- **Events**: `dpdp.on()` for `consent.granted`, `consent.withdrawn`, `erasure.scheduled`, `retention.ran`, `rights.opened`, `rights.closed`, `access.logged`, `daily.ran`.
- **`erase` on fields**: `"null"` (default), `"redact"` or `{ value }` (fixed or a function), so `NOT NULL` and `UNIQUE` columns can be erased.
- **Daily upkeep**: `dpdp.daily()` (erasure, access-log pruning and review, overdue requests) and `startDaily()` in `dpdp-kit/schedule`. Each step runs even if another fails (failures are in `report.errors`), and `startDaily` starts each review where the last successful one ended, so a failed night isn't skipped.
- **`audit --schema` checks erase settings against the columns**: `erase-not-null` when a `NOT NULL` column would be erased to `NULL`, `erase-type-mismatch` when the replacement doesn't fit the column. Without it, such a mistake shows up only when the task runs, often a year later.
- NestJS guards take a `request` option for GraphQL and other non-HTTP contexts; the Fastify guard falls back to 403 if `onDenied` sends nothing; event listeners each get their own copy of the payload; concurrent consent writes for one person back off with jitter.

### Upgrading from 0.2.x

1. **New table.** Add `accessLog` to your Drizzle schema (`export { accessLog } from "dpdp-kit/drizzle"`) and generate a migration, or run `ACCESS_LOG_DDL`.
2. **New audit warnings.** If you run `dpdp-kit audit --strict`, add a `security` block and a `contract` for each processor first, and mark high-risk fields with `protect` (or the build will fail on the new warnings).
3. **Custom `DataAccess`.** `eraseFields` now gets an optional fifth argument with each column's replacement value. Implementations that ignore it keep writing `NULL`, as before.
4. **Custom stores.** The access log needs `AccessLogStore` (`insertAccess`, `listAccess`, `pruneAccess`). Without it, `dpdp.access` throws `store-unsupported` and `daily()` skips it.

## 0.2.0

Rights requests (Sections 11–14, Rule 14), the retention runner (Section 8(7), Rule 8(3), legal holds), processor hooks, `drizzleData`, and the GitHub Action with pull request annotations.

## 0.1.2

Schema drift check: `audit --schema`, `checkSchema`, `drizzleSchema`, `notPersonal`.

## 0.1.0

Typed config, `audit` and the CLI, hash-chained consent records, erasure plans, the Drizzle store, Express and Hono guards.
