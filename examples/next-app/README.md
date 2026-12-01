# Chai & Co on Next.js and SQLite

The shop from the other examples, on the Next.js App Router, with dpdp-kit's records and the shop's own tables in one SQLite file (`node:sqlite`, Node.js 22.5+).

- `/` signs up, then shows `<ConsentNotice>` from `dpdp-kit/react`: the notice's own text, every purpose switched off, "Accept selected" and "Reject all" alike.
- `/privacy` is `<PrivacyCentre>`: choices, your data, requests, a nominee, and how to reach us.
- `app/privacy/[...path]/route.ts` mounts the API those screens call, with `createHandlers` from `dpdp-kit/next`.
- `app/[...path]/route.ts` is the rest of the shop's API (orders, a promo that needs consent, logged support reads, breaches, the evidence report), the same as the Express examples, so `../journey.mjs` runs against it.

```bash
npm install
npm run build && DEMO_CLOCK=1 npm start   # DEMO_CLOCK lets the journey move time forward
npm run journey                            # in another terminal
```

Sign-in is a cookie set at sign-up, or an `x-user-id` header: replace `lib/auth.ts` with your own authentication. `DB_FILE` picks the database file (default `.data/chai.db`).

## Children and inactivity (new in 0.7)

- `/` asks `<AgeQuestion>` after sign-up. Someone under 18 can give their date of birth; only the day they turn 18 leaves the browser. They get a code to give a parent instead of the consent screen.
- `/family` is the parent's page. They enter the child's code, pass the check (`verifyGuardian` in `lib/dpdp.ts`: a demo that matches the mobile number on their account), then choose with `<GuardianConsent>`. Targeted offers are left out: Section 9(3) bars them for children.
- The check shows the parent is an identifiable adult (Rule 10). It doesn't show they are the child's parent: decide that in your own process before you link them. A real app uses details it can trust, or a DigiLocker token.
- Sign-up and `POST /signin` record activity for inactivity erasure (Rule 8(1)). `POST /admin/inactivity/warn` logs the warnings that are due and records them; `daily()` erases what the account doesn't need 48 hours later.
- `dpdp_subjects` comes from `SQLITE_DDL`, which `lib/db.ts` runs on start. The pages follow the system's light or dark setting.
