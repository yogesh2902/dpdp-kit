# Chai & Co: Express + Mongoose + MongoDB

An online tea shop using [dpdp-kit](https://github.com/yogesh2902/dpdp-kit) for consent, rights requests, erasure, access logs and breach records. See [the examples overview](../README.md) for what it covers.

```bash
npm install
export MONGODB_URL=mongodb://localhost:27017/chai
npm run audit       # checks dpdp.config.ts against the models in src/models.ts
npm start
```

dpdp-kit creates its own collections and indexes (`dpdp_*`) on first use.

## The files

- [`dpdp.config.ts`](dpdp.config.ts) is the data map: every personal field, why it's held, and what happens when it's erased. It uses Mongoose model names (`User`), and `id` means `_id`.
- [`src/models.ts`](src/models.ts) holds the shop's Mongoose models.
- [`src/dpdp.ts`](src/dpdp.ts) sets up dpdp-kit: `mongoStore` for its records, and `mongoData` for your collections. It's given `() => mongoose.connection.db`, so it can be created before Mongoose connects.
- [`src/server.ts`](src/server.ts) is the API: sign-up with consent, the consent guard, access logging, the data summary, withdrawal, deletion, grievances and breaches.

## Children and inactivity (new in 0.7)

The config sets `children` and `inactivity`, so dpdp-kit keeps one row per person in `dpdp_subjects` (a collection, created on first use).

- **Children (Section 9).** A person can say they're under 18 (`POST /privacy/age`). Their own consent doesn't count. A parent links them (`POST /family/link`), is checked by `verifyGuardian` in `src/dpdp.ts`, and chooses for them at `/privacy/wards`. `personalised_offers` is marked `tracking: "targeted-advertising"`, so `/recommendations` refuses it for a child even with a parent's consent.
- **The check is a demo.** It accepts a parent who said they're 18 or over and types the mobile number on their account ("held-records"). A real app uses details it can trust, or a DigiLocker token. The check shows the parent is an identifiable adult (Rule 10). It doesn't show they are the child's parent: decide that in your own process before you link them.
- **Inactivity (Rule 8(1)–(2)).** `POST /signin` and sign-up call `dpdp.activity.touch()`. `POST /admin/inactivity/warn` logs the warnings that are due and records them with `markWarned()`; a real app sends them by email or SMS. 48 hours later `daily()` erases everything except what the account needs (`keep: ["account"]`).

`npm run audit` warns that `account` and `order_sms` are legitimate uses that may reach children (`child-legitimate-use`). That's on purpose: see [Children](https://dpdp-kit.js.org/docs/children/#legitimate-uses).

## Try the drift check

Add a field to the `User` schema in `src/models.ts`:

```ts
      aadhaarNumber: String,
```

`npm run audit` now fails: `schema.users.aadhaarNumber` looks personal but isn't in the data map. Fields inside subdocuments and arrays (`addresses: [addressSchema]`) are checked too.
