import { createDpdp, type VerifyGuardianInput, type VerifyGuardianResult } from "dpdp-kit";
import { mongoData, mongooseSchema, mongoStore } from "dpdp-kit/mongodb";
import mongoose from "mongoose";
import config from "../dpdp.config.js";
import { User } from "./models.js";

/** What the SMS vendor was asked to do. A real app calls MSG91's API here. */
export const processorCalls: string[] = [];

/** DEMO_CLOCK=1 lets the journey script move time forward; leave it off in production. */
let offsetMs = 0;
export const advanceClock = (ms: number) => {
  offsetMs += ms;
};

// A function, so dpdp can be created before mongoose.connect() has finished.
const db = () => mongoose.connection.db;

export const dpdp = createDpdp({
  config,
  store: mongoStore(db), // consent, rights requests, erasure tasks, access log, breaches
  // The models let the data map use model names (User) and `id`; ObjectId matches _id.
  data: mongoData(db, { schema: mongooseSchema(mongoose), ObjectId: mongoose.Types.ObjectId }),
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
  verifyGuardian,
  ...(process.env.DEMO_CLOCK === "1" ? { now: () => new Date(Date.now() + offsetMs) } : {}),
});

// Rule 10: check that the person who says they're the parent is an identifiable adult. This demo
// uses records the shop already holds ("held-records"): they told us they're 18 or over, and the
// mobile number they type matches their account. A real app relies on details it can trust, such
// as a KYC record, or a DigiLocker token ("virtual-token"). The check never shows that they are
// the child's parent: that's for your own process, before you call guardians.link().
async function verifyGuardian({ guardianId, details }: VerifyGuardianInput): Promise<VerifyGuardianResult> {
  const parent = mongoose.isValidObjectId(guardianId) ? await User.findById(guardianId).lean() : null;
  const adult = (await dpdp.guardians.status(guardianId)).ageStatus === "adult";
  if (parent && adult && details.phone === parent.phone) return { ok: true, method: "held-records" };
  return { ok: false, reason: "details don't match our records" };
}
