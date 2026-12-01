// Tables created by 0.6 have no dpdp_subjects. They keep working as they are, and MIGRATE_0_6_DDL
// adds the table (safe to run twice) without touching anything else.
import { PGlite } from "@electric-sql/pglite";
import { describe, expect, it } from "vitest";
import { DPDP_DDL, MIGRATE_0_6_DDL, SUBJECTS_DDL } from "../src/drizzle.js";
import { createDpdp, defineConfig } from "../src/index.js";
import { backends } from "./pg-backends.js";

const config = defineConfig({
  fiduciary: { name: "Chai & Co" },
  purposes: {
    receipts: { basis: "legitimate-use", legitimateUse: "7(a)", retain: "while-active" },
    offers: { basis: "consent", retain: { afterWithdrawal: "0d" } },
  },
  data: { users: { table: "users", subject: "id", fields: { phone: { category: "contact", purposes: ["receipts", "offers"] } } } },
});

/** Every table as 0.6's DPDP_DDL created them. */
const TABLES_0_6 = DPDP_DDL.replace(`\n${SUBJECTS_DDL}`, "");

it("0.6's tables are 0.7's without dpdp_subjects", () => {
  expect(TABLES_0_6).not.toContain("dpdp_subjects");
  expect(TABLES_0_6.length).toBeLessThan(DPDP_DDL.length);
});

describe.each(backends)("0.6 tables with the $name store", (backend) => {
  it("work unchanged, then gain dpdp_subjects from the migration", async () => {
    const client = new PGlite();
    await client.exec(TABLES_0_6);
    const store = backend.store(client);
    const dpdp = createDpdp({ config, store });
    await dpdp.consent.grant("u1", ["offers"]);
    await dpdp.consent.object("u1", ["receipts"]);
    await dpdp.daily();

    await client.exec(MIGRATE_0_6_DDL);
    await client.exec(MIGRATE_0_6_DDL); // twice is fine
    const indexes = await client.query<{ indexname: string }>(`SELECT indexname FROM pg_indexes WHERE tablename = 'dpdp_subjects' ORDER BY 1`);
    expect(indexes.rows.map((r) => r.indexname)).toEqual(["dpdp_subjects_active_idx", "dpdp_subjects_age_idx", "dpdp_subjects_guardian_idx", "dpdp_subjects_pkey"]);

    await store.touchSubject("u1", "2026-12-02T10:00:00.000Z");
    expect(await store.getSubject("u1")).toMatchObject({ subjectId: "u1", lastActiveAt: "2026-12-02T10:00:00.000Z", version: 1 });
    expect(await dpdp.consent.verify("u1")).toEqual({ ok: true, events: 2 });
    await client.close();
  });
});
