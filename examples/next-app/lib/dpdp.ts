import { createDpdp, type Dpdp, type VerifyGuardianInput, type VerifyGuardianResult } from "dpdp-kit";
import { sqliteData, sqliteStore } from "dpdp-kit/sqlite";
import config from "../dpdp.config";
import { db, query } from "./db";

type Purpose = keyof typeof config.purposes;

// One instance per process, however often Next.js loads this module.
const g = globalThis as unknown as { chai?: { dpdp: Dpdp<Purpose>; processorCalls: string[]; offset: { ms: number } } };

function make() {
  /** What the SMS vendor was asked to do. A real app calls MSG91's API here. */
  const processorCalls: string[] = [];
  /** DEMO_CLOCK=1 lets the journey script move time forward; leave it off in production. */
  const offset = { ms: 0 };
  const dpdp = createDpdp({
    config,
    store: sqliteStore(query), // consent, rights requests, erasure tasks, access log, breaches, notices
    data: sqliteData(query), // reads, corrects and erases personal data in the shop's own tables
    processors: {
      msg91: {
        stop: async ({ subjectId, purposes }) => {
          processorCalls.push(`stop:msg91:${subjectId}:${purposes.join(",")}`);
        },
        erase: async ({ subjectId, purposes }) => {
          processorCalls.push(`erase:msg91:${subjectId}:${purposes.join(",")}`);
        },
      },
    },
    verifyGuardian: async ({ guardianId, details }: VerifyGuardianInput): Promise<VerifyGuardianResult> => {
      // Rule 10: check that the person who says they're the parent is an identifiable adult. This demo
      // uses records the shop already holds ("held-records"): they told us they're 18 or over, and the
      // mobile number they type matches their account. A real app relies on details it can trust, such
      // as a KYC record, or a DigiLocker token ("virtual-token"). The check never shows that they are
      // the child's parent: that's for your own process, before you call guardians.link().
      const parent = db().prepare("SELECT phone FROM users WHERE id = ?").get(guardianId) as { phone: string } | undefined;
      const adult = (await dpdp.guardians.status(guardianId)).ageStatus === "adult";
      if (parent && adult && details.phone === parent.phone) return { ok: true, method: "held-records" };
      return { ok: false, reason: "details don't match our records" };
    },
    ...(process.env.DEMO_CLOCK === "1" ? { now: () => new Date(Date.now() + offset.ms) } : {}),
  });
  return { dpdp, processorCalls, offset };
}

export const { dpdp, processorCalls, offset } = (g.chai ??= make());
