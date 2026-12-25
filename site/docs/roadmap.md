---
title: Roadmap
description: What's shipped, what's being built now, and what's planned.
---

dpdp-kit is growing from a backend toolkit into a full-stack one: the same `dpdp.config.ts` will drive the screens people see, on the web and on mobile. It ships in milestones, each tested end to end before its npm release.

## Shipped


| Version | Adds |
|---|---|
| **0.1** | Config and types, `audit` and the CLI, consent records, erasure plans, the Drizzle store, Express and Hono guards |
| **0.1.2** | Schema drift check: `audit --schema`, `checkSchema`, `drizzleSchema`, `notPersonal` |
| **0.2.0** | Rights requests (Sections 11–14, Rule 14), the retention runner that carries out erasure (Section 8(7), Rule 8(3), legal holds), processor hooks, `drizzleData`, and the GitHub Action with pull request annotations |
| **0.3.0** | [Security safeguards and access logs](../security/) (Rule 6), Fastify and NestJS [guards](../guards/), [events](../events/), `erase` replacements for `NOT NULL` columns, and [daily upkeep](../daily/) |
| **0.4.0** | [Breach records](../breaches/) (Section 8(6), Rule 7) with the 72-hour Board report; [Prisma, MongoDB and Mongoose](../storage/) stores and data access; drift checks on Prisma schemas and Mongoose models; [example apps](https://github.com/yogesh2902/dpdp-kit/tree/main/examples) run in CI |
| **0.5.0** | [Notices](../notices/) that meet Rule 3, built from the config and saved as proof; [objections](../objections/) to a Section 7(a) use; [rights requests](../rights/) completed (corrections, identity checks, nominees, acknowledgements); [cross-border transfers](../transfers/) (Section 16); an [HTTP API](../http/) for Express, Hono and Next.js; the [evidence report](../evidence/); npm releases with provenance |
| **0.6.0** | A ready-made consent screen and privacy centre for [React](../react/) and [React Native](../react-native/), on a typed [client](../client/) for the HTTP API; [SQLite and MySQL](../storage/) stores and data access; Next.js and Expo example apps; a contract test suite that every store passes |
| **0.7.0** | [`dpdp-kit init`](../audit/#start-with-init) writes a starter config from your schema; [children's data](../children/) (Section 9, Rules 10–12): guardian consent checked by your own `verifyGuardian()` and recorded, no tracking or targeted advertising, age and guardian consent screens for React and React Native; [inactivity erasure](../inactivity/) (Rule 8(1)–(2), Third Schedule) with the 48-hour warning; a `dpdp_subjects` table for per-person status |
| **0.8.0** | [Supabase and plain SQL](../supabase/): `audit --schema` and `init` read `.sql` files; [`adultsOnly`](../children/#adults-only-services) for services that refuse anyone under 18; docs checked against the Gazette texts |
| **0.9.0** | [Files in Supabase Storage and S3](../files/) erased with the person's data; [`erase: "rows"`](../erasure/#delete-whole-rows) for tables whose rows mean nothing without the person; consenting again stops an earlier erasure; the runtime in [Supabase Edge Functions](../supabase/#8-edge-functions) and Deno |
| **0.10.0** | [`dpdp-kit check-deletion`](../audit/#check-what-deleting-an-account-does) shows what deleting an account does to your database, with no config, on the command line and in the [GitHub Action](../audit/#in-github-actions); [proof after deletion](../erasure/#prove-nothing-is-left); `init` maps [rows several people share](../erasure/#rows-two-people-share) once per person; `audit --schema` warns about unmapped tables linked to a person |

## Later

- **Erasure in more places**: caches, search indexes and logs.
- **Consent Manager interop** (Sections 6(7)–6(9), Rule 4).

Plans can change as the law and the community shape them. Ideas and requests are welcome as [GitHub issues](https://github.com/yogesh2902/dpdp-kit/issues).
