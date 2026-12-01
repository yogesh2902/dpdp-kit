// Chai & Co's API. The x-user-id and x-staff-id headers stand in for your own authentication.
import { DpdpError, formatEvidence, type InactiveCursor } from "dpdp-kit";
import { dpdpRouter, logAccess, requireConsent } from "dpdp-kit/express";
import express, { type NextFunction, type Request, type Response } from "express";
import mongoose from "mongoose";
import { Order, User } from "./models.js";
import { advanceClock, dpdp, processorCalls } from "./dpdp.js";

const app = express();
app.use(express.json());
const userId = (req: Request) => req.header("x-user-id");
const staffId = (req: Request) => req.header("x-staff-id");

// ---- Customers ----

app.post("/signup", async (req, res) => {
  const { name, phone, email, city, interests, consents = [] } = req.body;
  const user = await User.create({ name, phone, email, city, interests });
  await dpdp.activity.touch(String(user.id)); // signing up is approaching you (Rule 8(1))
  // Section 6: record what they agreed to. With notice in the config, the event records the
  // version of the notice they saw (GET /privacy/notice), and the notice is kept as proof.
  const event =
    consents.length > 0
      ? await dpdp.consent.grant(user.id, consents, { channel: "web", evidence: { ip: req.ip ?? "", userAgent: req.header("user-agent") ?? "" } })
      : undefined;
  res.status(201).json({ id: user.id, noticeVersion: event?.noticeVersion });
});

app.post("/orders", async (req, res) => {
  const order = await Order.create({ userId: userId(req), address: req.body.address, total: req.body.total });
  res.status(201).json({ id: order.id });
});

// The privacy centre: the notice, consents, objections, the person's data, rights requests and
// nominees, and /privacy/admin for the privacy team. See dpdp-kit.js.org/docs/http/.
app.use("/privacy", dpdpRouter(dpdp, { subject: userId, admin: staffId }));

// Only people who agreed to marketing get promotions; everyone else gets a plain 403.
app.post("/promo", requireConsent(dpdp, "marketing_sms", { subject: userId }), (_req, res) => {
  res.json({ sent: true });
});

app.post("/me/delete", async (req, res) => {
  const { tasks } = await dpdp.erasure.deleteAccount(userId(req)!);
  res.json({ scheduled: tasks.length });
});

// The demo's sign-in: a real app checks a password or a one-time code here. Signing in is the
// person coming back, so it counts as activity for inactivity erasure (Rule 8(1)).
app.post("/signin", async (req, res) => {
  await dpdp.activity.touch(userId(req)!);
  res.json({ ok: true });
});

// Section 9: a parent links their child's account; the child's sign-up shows them the code. How
// you accept that someone is the parent is your own process: dpdp-kit's check (Rule 10) only shows
// they are an identifiable adult. They then verify and choose at /privacy/wards.
app.post("/family/link", async (req, res) => {
  res.json(await dpdp.guardians.link(req.body.childId, userId(req)!, { kind: "parent" }));
});

// Teas picked from what the person browses: targeted advertising, refused for children (Section 9(3)).
app.post("/recommendations", requireConsent(dpdp, "personalised_offers", { subject: userId }), (_req, res) => {
  res.json({ teas: ["Nilgiri Frost", "Assam Gold"] });
});

// ---- Support and the privacy team ----

// Rule 6(1)(c): every read of a customer's record is logged with who, why and what.
app.get(
  "/support/users/:id",
  logAccess(dpdp, { purpose: "account", fields: ["users.phone", "users.email", "orders"], actor: staffId, subject: (req) => req.params.id }),
  async (req, res) => {
    res.json(await User.findById(req.params.id).lean());
  },
);

app.get("/admin/access", async (req, res) => {
  res.json({ entries: await dpdp.access.list({ actor: req.query.actor as string }) });
});

app.post("/admin/breaches", async (req, res) => {
  const { compromisedActor, ...input } = req.body;
  const breach = await dpdp.breach.open(input);
  // Everyone the compromised account read is affected.
  const affected = compromisedActor ? await dpdp.breach.addAffectedFromAccessLog(breach.id, { actor: compromisedActor }) : 0;
  res.status(201).json({ id: breach.id, affected });
});

app.get("/admin/breaches/:id", async (req, res) => {
  res.json({ status: await dpdp.breach.status(req.params.id), notice: await dpdp.breach.notice(req.params.id) });
});

app.patch("/admin/breaches/:id", async (req, res) => {
  res.json(await dpdp.breach.update(req.params.id, req.body));
});

app.post("/admin/breaches/:id/board-notified", async (req, res) => {
  res.json(await dpdp.breach.boardNotified(req.params.id));
});

app.post("/admin/breaches/:id/notified", async (req, res) => {
  res.json({ marked: await dpdp.breach.markNotified(req.params.id, req.body.subjectIds, { channel: req.body.channel }) });
});

// Rule 8(2): warn people before inactivity erasure. A real app sends the drafted notice by email or
// SMS, in the person's language; here it's logged. Run it daily, after dpdp.daily().
app.post("/admin/inactivity/warn", async (_req, res) => {
  const warned: string[] = [];
  let after: InactiveCursor | undefined;
  for (;;) {
    const batch = await dpdp.inactivity.pending(100, after);
    if (batch.length === 0) break;
    for (const w of batch) console.log(`Inactivity warning to ${w.subjectId}: ${w.notice.text.split("\n")[0]}`);
    await dpdp.inactivity.markWarned(batch.map((w) => w.subjectId), { channel: "email" });
    warned.push(...batch.map((w) => w.subjectId));
    after = batch.at(-1);
  }
  res.json({ warned });
});

app.get("/admin/inactivity/:id", async (req, res) => {
  res.json(await dpdp.inactivity.status(req.params.id));
});

app.get("/admin/consents/:id/verify", async (req, res) => {
  res.json(await dpdp.consent.verify(req.params.id));
});

// The evidence report, as Markdown: what the config declares and what the records show.
app.get("/admin/evidence", async (req, res) => {
  const report = await dpdp.evidence(req.query.from ? { from: String(req.query.from) } : {});
  res.type("text/markdown").send(formatEvidence(report));
});

// Once a day in production: startDaily(dpdp) from dpdp-kit/schedule, or your own cron.
app.post("/admin/daily", async (_req, res) => {
  res.json(await dpdp.daily());
});

// ---- For the journey script only ----

if (process.env.DEMO_CLOCK === "1") {
  app.post("/__dev/advance", (req, res) => {
    advanceClock(req.body.days * 24 * 60 * 60 * 1000);
    res.json({ ok: true });
  });
  app.get("/__dev/processor-calls", (_req, res) => {
    res.json({ calls: processorCalls });
  });
}

app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  if (err instanceof DpdpError) return void res.status(400).json({ error: err.code, message: err.message });
  console.error(err);
  res.status(500).json({ error: "internal" });
});

await mongoose.connect(process.env.MONGODB_URL ?? "mongodb://127.0.0.1:27017/chai");
const port = Number(process.env.PORT ?? 3000);
app.listen(port, () => console.log(`Chai & Co on http://127.0.0.1:${port}`));
