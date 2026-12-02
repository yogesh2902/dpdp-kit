// Erasure after a period of inactivity: Rule 8(1)–(2) of the DPDP Rules and the Third Schedule.
//
// Rule 8(1): an e-commerce entity or social media intermediary with at least two crore registered
// users in India, or an online gaming intermediary with at least fifty lakh, erases a person's data
// once three years pass from when they last approached it for the purpose or exercised their rights,
// or from the Rules' commencement, whichever is latest. Data needed for the person to access their
// account, and any virtual token they can use for money, goods or services, is kept.
// Rule 8(2): at least 48 hours before the period ends, tell the person their data will be erased
// unless they log in, get in touch or exercise their rights.
//
// The timing below is pure; `inactivityRuntime` connects it to the store for `createDpdp`.
import { currentGuardian, needsGuardian } from "./children.js";
import { type DpdpConfig, type InactivityConfig, indiaMidnight, RULES_COMMENCE } from "./config.js";
import { type Duration, durationMs } from "./duration.js";
import { type ErasurePlan, planErasure } from "./erasure.js";
import { DpdpError } from "./errors.js";
import type { ErasureTask } from "./records.js";
import type { ConsentEvent } from "./store.js";
import type { TaskOptions } from "./retention.js";
import { type ConsentStore, type DpdpStore, isDpdpStore } from "./store.js";
import { byActivity, type InactiveCursor, isSubjectStore, type Subject, type SubjectStore, type SubjectWrite, warnedSinceActive } from "./subjects.js";

export { RULES_COMMENCE, RULES_PUBLISHED } from "./config.js";
export const DEFAULT_INACTIVITY_PERIOD: Duration = "3y";
export const DEFAULT_WARN_BEFORE: Duration = "7d";
/** Rule 8(2): the warning comes at least this long before erasure. */
export const MIN_WARNING_HOURS = 48;
const MIN_WARNING_MS = MIN_WARNING_HOURS * 3_600_000;
/** A person's automatic activity is written at most once an hour per process. */
export const TOUCH_THROTTLE_MS = 3_600_000;
const DAY_MS = 86_400_000;
/** Times this far ahead of the clock are refused: a future time would pin a person's activity. */
const FUTURE_SLACK_MS = 5 * 60_000;
/** A claim to schedule erasure with no tasks recorded this long after it was made is from a run that died. */
const STALE_CLAIM_MS = 15 * 60_000;
const PAGE = 1000;
/** `DailyReport.inactivity.warningsDue` counts up to this many. */
export const WARNINGS_DUE_CAP = 10_000;

/** `at` moved by a duration. Years are calendar years, so three years from 13 May 2027 is 13 May 2030. */
export function addPeriod(at: number, d: Duration, sign: 1 | -1 = 1): number {
  if (d.endsWith("y")) {
    const date = new Date(at);
    date.setUTCFullYear(date.getUTCFullYear() + sign * Number(d.slice(0, -1)));
    return date.getTime();
  }
  return at + sign * durationMs(d);
}

const settings = (cfg: InactivityConfig<string>) => ({
  after: cfg.after ?? DEFAULT_INACTIVITY_PERIOD,
  warnBefore: cfg.warnBefore ?? DEFAULT_WARN_BEFORE,
  countFrom: indiaMidnight(cfg.countFrom ?? RULES_COMMENCE),
});

/** Where a person stands, from their row in `dpdp_subjects`. Times are ISO 8601. */
export interface InactivityStatus {
  subjectId: string;
  lastActiveAt: string;
  /** When the period of inactivity ends: three years after `lastActiveAt`, or after `countFrom` (default 13 May 2027) if later. */
  periodEnd: string;
  /** When the warning is due: `warnBefore` before `periodEnd`. */
  warnAt: string;
  /** When they were warned, if after their last activity. */
  warnedAt?: string;
  /** When their data may be erased: `periodEnd`, or 48 hours after the warning if later. Only once warned. */
  eraseOn?: string;
  /** When erasure was scheduled, if it was and they haven't been active since. */
  scheduledAt?: string;
  state: "active" | "warning-due" | "warned" | "erasure-due" | "erasure-scheduled";
}

/** What dpdp-kit keeps in the person's `data.inactivity`. */
interface Recorded {
  /** How the last warning was sent. */
  channel?: string;
  /** When erasure was scheduled, and the last activity it was based on. */
  scheduledAt?: string;
  basedOn?: string;
  tasks?: number;
  /** When scheduled erasure was cancelled because the person came back. */
  cancelledAt?: string;
}
const recorded = (s: Subject): Recorded => (typeof s.data.inactivity === "object" && s.data.inactivity !== null ? (s.data.inactivity as Recorded) : {});

const iso = (ms: number) => new Date(ms).toISOString();
const sameTime = (a: string | undefined, b: string | undefined) => a !== undefined && b !== undefined && Date.parse(a) === Date.parse(b);

/** Erasure scheduled for this person's current spell of inactivity. */
const isScheduled = (s: Subject) => {
  const r = recorded(s);
  return r.scheduledAt !== undefined && sameTime(r.basedOn, s.lastActiveAt);
};

/** The timing for one person, or undefined if no activity is recorded for them. */
export function inactivityStatus(cfg: InactivityConfig<string>, subject: Subject, now: Date | string = new Date()): InactivityStatus | undefined {
  if (subject.lastActiveAt === undefined) return undefined;
  const { after, warnBefore, countFrom } = settings(cfg);
  const nowMs = new Date(now).getTime();
  const periodEnd = addPeriod(Math.max(Date.parse(subject.lastActiveAt), countFrom), after);
  const warnAt = addPeriod(periodEnd, warnBefore, -1);
  const warned = warnedSinceActive(subject) ? subject.warnedAt : undefined;
  const eraseOn = warned !== undefined ? Math.max(periodEnd, Date.parse(warned) + MIN_WARNING_MS) : undefined;
  const scheduled = isScheduled(subject) ? recorded(subject).scheduledAt : undefined;
  const state: InactivityStatus["state"] =
    scheduled !== undefined ? "erasure-scheduled"
    : eraseOn !== undefined ? (eraseOn <= nowMs ? "erasure-due" : "warned")
    : warnAt <= nowMs ? "warning-due"
    : "active";
  return {
    subjectId: subject.subjectId,
    lastActiveAt: subject.lastActiveAt,
    periodEnd: iso(periodEnd),
    warnAt: iso(warnAt),
    ...(warned !== undefined ? { warnedAt: warned } : {}),
    ...(eraseOn !== undefined ? { eraseOn: iso(eraseOn) } : {}),
    ...(scheduled !== undefined ? { scheduledAt: scheduled } : {}),
    state,
  };
}

/**
 * Upper bounds on `lastActiveAt` for `listInactive`: anyone due a warning, or due erasure, was last
 * active before these. Undefined while nobody can be (before `countFrom` plus the period). A day of
 * margin for calendar years; the exact check is `inactivityStatus`.
 */
export function inactivityBounds(cfg: InactivityConfig<string>, now: Date | string): { warn?: string; erase?: string } {
  const { after, warnBefore, countFrom } = settings(cfg);
  const nowMs = new Date(now).getTime();
  const firstEnd = addPeriod(countFrom, after);
  const bounds: { warn?: string; erase?: string } = {};
  if (addPeriod(firstEnd, warnBefore, -1) <= nowMs) bounds.warn = iso(addPeriod(addPeriod(nowMs, warnBefore), after, -1) + DAY_MS);
  if (firstEnd <= nowMs) bounds.erase = iso(addPeriod(nowMs, after, -1) + DAY_MS);
  return bounds;
}

/** The warning to send a person before their data is erased (Rule 8(2)). */
export interface InactivityNotice {
  /** The whole message, ready to send by email, SMS or in-app. */
  text: string;
  /** The date shown: erasure on or after it. */
  eraseOn: string;
  /** What will be kept, from the descriptions of the `keep` purposes. */
  kept: string[];
  contact: string;
  /** Parts dpdp-kit couldn't fill in: set `fiduciary.dpo` for the contact. */
  missing: Array<"contact">;
}

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
/** A date as people in India read it, e.g. "13 May 2030", in Indian time. */
export function indianDate(at: string): string {
  const d = new Date(Date.parse(at) + 330 * 60_000);
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

/** Draft the warning for one person, like `personNotice` for a breach. English; translate it if you need to. */
export function warningNotice(config: DpdpConfig<string>, input: { lastActiveAt: string; eraseOn: string }): InactivityNotice {
  const keep = (config.inactivity?.keep ?? []) as readonly string[];
  const kept = keep.map((p) => config.purposes[p]?.description?.trim() || p);
  const contact = config.fiduciary.dpo ? `If you have questions, contact ${config.fiduciary.dpo}, on behalf of ${config.fiduciary.name}.` : "";
  const text = [
    `We haven't seen you at ${config.fiduciary.name} since ${indianDate(input.lastActiveAt)}.`,
    `Under Rule 8 of the Digital Personal Data Protection Rules, 2025, we will erase your personal data on or after ${indianDate(input.eraseOn)}, unless you sign in, get in touch with us or exercise your rights under the Act before then.`,
    kept.length > 0 ? `We will keep only what is needed for: ${kept.join("; ")}.` : "",
    contact,
  ]
    .filter(Boolean)
    .join("\n\n");
  return { text, eraseOn: input.eraseOn, kept, contact, missing: contact ? [] : ["contact"] };
}

/** The evidence key on the withdrawal dpdp-kit records when inactivity erasure is scheduled. */
export const INACTIVITY_REASON_KEY = "dpdp:reason";

/** One person whose warning is due, from `dpdp.inactivity.pending()`. */
export interface InactivityWarning {
  subjectId: string;
  /**
   * Send the warning to this person instead: the verified guardian of a child or of a person with
   * disability, who acts for them (Section 2(j)). Absent when the person decides for themselves.
   */
  sendTo?: string;
  lastActiveAt: string;
  /** Erasure on or after this, if you warn them now. */
  eraseOn: string;
  notice: InactivityNotice;
}

/** What the `inactivity` step of `daily()` did. */
export interface InactivityReport {
  /** People whose warning is due and not yet recorded with `markWarned()`, counted up to 10 000. */
  warningsDue: number;
  /** People whose erasure was scheduled in this run. */
  scheduled: number;
}

/** The inactivity part of the evidence report. */
export interface InactivityEvidence {
  class: string;
  after: Duration;
  warnBefore: Duration;
  keep: string[];
  /** People with a row in `dpdp_subjects`. */
  tracked: number;
  /** Warnings due and not yet sent. */
  warningsPending: number;
  /** Of those, past the point where 48 hours' notice before the period ends is still possible. */
  warningsOverdue: number;
  /** People warned since their last activity. */
  warningsSent: number;
  /** People whose data is scheduled for erasure, or erased, for inactivity. */
  erasureScheduled: number;
}

export interface InactivityEvents {
  "inactivity.scheduled": { subjectId: string; warnedAt: string; plan: ErasurePlan; tasks: ErasureTask[]; withdrawn?: ConsentEvent };
  "inactivity.cancelled": { subjectId: string; cancelled: ErasureTask[] };
}

export interface ActivityRow {
  subjectId: string;
  /** When they last approached you, e.g. your `last_login_at` column. */
  lastActiveAt: string | Date | null;
}

interface Context {
  config: DpdpConfig<string>;
  store: ConsentStore;
  now: () => Date;
  maxRetries: number;
  schedule: (plan: ErasurePlan, options: TaskOptions) => Promise<ErasureTask[]>;
  /** Record that the consents to these purposes ended (Rule 8(1)); nothing if none is still granted. */
  endConsents: (subjectId: string, purposes: readonly string[]) => Promise<ConsentEvent | undefined>;
  emit: <E extends keyof InactivityEvents>(event: E, payload: InactivityEvents[E]) => void;
}

const isoInput = (value: string | Date | undefined, name: string, now?: Date): string | undefined => {
  if (value === undefined) return undefined;
  const ms = value instanceof Date ? value.getTime() : typeof value === "string" ? Date.parse(value) : Number.NaN;
  if (Number.isNaN(ms)) throw new DpdpError("invalid-input", `${name} must be a Date or an ISO 8601 date and time, e.g. "2027-06-01T10:00:00Z"`);
  if (now && ms > now.getTime() + FUTURE_SLACK_MS) throw new DpdpError("invalid-input", `${name} is in the future: ${iso(ms)}`);
  return iso(ms);
};

const toWrite = (s: Subject): SubjectWrite => {
  const { lastActiveAt: _a, version: _v, updatedAt: _u, ...write } = s;
  return write;
};

/** The store calls behind `dpdp.activity`, `dpdp.inactivity`, and the daily step. */
export function inactivityRuntime(ctx: Context) {
  const { config } = ctx;
  const cfg = config.inactivity;
  const nowIso = () => ctx.now().toISOString();
  const allPurposes = Object.keys(config.purposes);

  function subjects(): SubjectStore {
    if (!cfg) throw new DpdpError("inactivity-not-configured", "Set `inactivity` in the config to track activity and erase after inactivity (Rule 8(1))");
    return ctx.store as unknown as SubjectStore; // createDpdp checked it is one
  }
  const tasks = (): DpdpStore | undefined => (isDpdpStore(ctx.store) ? ctx.store : undefined);

  /** Read, change and save a person's row, retrying when another writer got there first. */
  async function change(subjectId: string, next: (s: Subject) => SubjectWrite | undefined): Promise<Subject | undefined> {
    for (let attempt = 1; ; attempt++) {
      const s = await subjects().getSubject(subjectId);
      if (!s) return undefined;
      const write = next(s);
      if (!write) return undefined;
      if (await subjects().putSubject(write, s.version, nowIso())) return { ...s, ...write };
      if (attempt >= ctx.maxRetries) throw new DpdpError("write-conflict", `Gave up after ${ctx.maxRetries} conflicting updates to ${subjectId}`);
      await new Promise((r) => setTimeout(r, Math.random() * 5 * attempt));
    }
  }
  const withRecorded = (s: Subject, r: Recorded): SubjectWrite => ({ ...toWrite(s), data: { ...s.data, inactivity: r } });

  /** Pages through `listInactive`. */
  async function* scan(warned: boolean, before: string): AsyncGenerator<Subject> {
    let after: InactiveCursor | undefined;
    for (;;) {
      const page = await subjects().listInactive({ before, warned, limit: PAGE, ...(after ? { after } : {}) });
      // A store that ignores `after` would return the same page forever: stop instead.
      const cursor = after;
      const fresh = cursor ? page.filter((s) => byActivity(s, { ...s, ...cursor }) > 0) : page;
      yield* fresh;
      const last = fresh.at(-1);
      if (page.length < PAGE || fresh.length < page.length || !last?.lastActiveAt) return;
      after = { lastActiveAt: last.lastActiveAt, subjectId: last.subjectId };
    }
  }

  /** The person came back after erasure was scheduled: cancel what hasn't run. Data already erased stays erased. */
  async function cancel(s: Subject): Promise<void> {
    const cancelled: ErasureTask[] = [];
    const store = tasks();
    if (store) {
      for (const status of ["pending", "failed"] as const) {
        for (const task of await store.listTasks({ subjectId: s.subjectId, status })) {
          if (task.reason !== "inactivity") continue;
          const done: ErasureTask = { ...task, status: "cancelled", note: "Active again" };
          await store.updateTask(done);
          cancelled.push(done);
        }
      }
    }
    const at = nowIso();
    const cleared = await change(s.subjectId, (cur) => {
      const { scheduledAt: _s, basedOn: _b, tasks: _t, ...rest } = recorded(cur);
      return recorded(cur).scheduledAt === undefined ? undefined : withRecorded(cur, { ...rest, cancelledAt: at });
    });
    if (cancelled.length > 0 || cleared) ctx.emit("inactivity.cancelled", { subjectId: s.subjectId, cancelled });
  }

  /** Record activity, and cancel erasure scheduled for an earlier spell of inactivity. */
  async function record(subjectId: string, at: string): Promise<void> {
    await subjects().touchSubject(subjectId, at);
    const s = await subjects().getSubject(subjectId);
    const r = s ? recorded(s) : {};
    if (s && r.scheduledAt !== undefined && !sameTime(r.basedOn, s.lastActiveAt)) await cancel(s);
  }

  // One write per person per hour from each process is plenty for a three-year period.
  const touched = new Map<string, number>();

  /** Claimed by a run that never recorded its tasks: it died between the claim and inserting them. */
  const staleClaim = (s: Subject, nowMs: number) => {
    const r = recorded(s);
    return isScheduled(s) && r.tasks === undefined && nowMs - Date.parse(r.scheduledAt!) > STALE_CLAIM_MS;
  };

  async function scheduleFor(s: Subject, warnedAt: string): Promise<boolean> {
    const at = nowIso();
    // Claim the person first: of two servers running daily() at once, only one schedules. Tasks are
    // inserted after the claim, so the retention runner never sees a task without one.
    const claimed = await change(s.subjectId, (cur) =>
      (isScheduled(cur) && !staleClaim(cur, Date.parse(at))) || !sameTime(cur.lastActiveAt, s.lastActiveAt)
        ? undefined
        : withRecorded(cur, { ...recorded(cur), scheduledAt: at, basedOn: s.lastActiveAt! }),
    );
    if (!claimed) return false;
    const keep = (cfg!.keep ?? []) as readonly string[];
    const plan = planErasure(config, { subjectId: s.subjectId, reason: "inactivity", ended: allPurposes.filter((p) => !keep.includes(p)), remaining: [...keep] });
    let scheduled: ErasureTask[];
    try {
      // Rule 8(3)'s year counts from the processing, and the last activity was years ago: due at once.
      scheduled = await ctx.schedule(plan, { minimumFrom: s.lastActiveAt! });
    } catch (err) {
      await change(s.subjectId, (cur) => {
        const { scheduledAt: _s, basedOn: _b, ...rest } = recorded(cur);
        return withRecorded(cur, rest);
      });
      throw err;
    }
    await change(s.subjectId, (cur) => (isScheduled(cur) ? withRecorded(cur, { ...recorded(cur), tasks: scheduled.length }) : undefined));
    // The consents whose data is erased end too, so nothing keeps using what's kept (a phone number
    // kept for sign-in, say) for them. A person who comes back consents again.
    const withdrawn = await ctx.endConsents(s.subjectId, plan.ended);
    ctx.emit("inactivity.scheduled", { subjectId: s.subjectId, warnedAt, plan, tasks: scheduled, ...(withdrawn ? { withdrawn } : {}) });
    // A touch between reading the row and claiming it wouldn't have seen the claim: check again.
    const after = await subjects().getSubject(s.subjectId);
    if (after && !sameTime(after.lastActiveAt, s.lastActiveAt)) await cancel(after);
    return true;
  }

  return {
    /**
     * For the retention runner: why an inactivity task must not run, or undefined if it may. It
     * may only while the erasure it belongs to still stands: the person hasn't been active since.
     */
    async vetoTask(task: ErasureTask): Promise<string | undefined> {
      if (task.reason !== "inactivity" || !cfg) return undefined;
      const s = await subjects().getSubject(task.subjectId);
      return s && isScheduled(s) ? undefined : "Active again";
    },

    activity: {
      async touch(subjectId: string, at?: string | Date): Promise<void> {
        if (!cfg) return;
        if (typeof subjectId !== "string" || subjectId.length === 0) throw new DpdpError("invalid-subject", "subjectId must be a non-empty string");
        const when = isoInput(at, "at", ctx.now());
        if (when === undefined) {
          const now = ctx.now().getTime();
          const last = touched.get(subjectId);
          if (last !== undefined && now - last < TOUCH_THROTTLE_MS && now >= last) return;
          await record(subjectId, iso(now));
          if (touched.size >= 50_000) touched.clear();
          touched.set(subjectId, now);
          return;
        }
        await record(subjectId, when);
      },

      async import(rows: Iterable<ActivityRow> | AsyncIterable<ActivityRow>): Promise<{ imported: number; skipped: number }> {
        subjects();
        const result = { imported: 0, skipped: 0 };
        let batch: Promise<void>[] = [];
        // Every write started is awaited before anything is thrown.
        const settle = async () => {
          const failed = (await Promise.allSettled(batch)).find((r) => r.status === "rejected");
          batch = [];
          if (failed) throw failed.reason;
        };
        try {
          for await (const row of rows) {
            if (typeof row?.subjectId !== "string" || row.subjectId.length === 0) throw new DpdpError("invalid-subject", "Each row needs a subjectId");
            // People who never signed in have nothing to import.
            if (row.lastActiveAt === null || row.lastActiveAt === undefined) {
              result.skipped++;
              continue;
            }
            batch.push(record(row.subjectId, isoInput(row.lastActiveAt, `lastActiveAt for ${row.subjectId}`, ctx.now())!));
            result.imported++;
            if (batch.length >= 50) await settle();
          }
        } finally {
          await settle();
        }
        return result;
      },
    },

    inactivity: {
      async pending(limit = 100, after?: InactiveCursor): Promise<InactivityWarning[]> {
        const store = subjects();
        const now = ctx.now();
        const { warn } = inactivityBounds(cfg!, now);
        if (!warn) return [];
        const out: InactivityWarning[] = [];
        const cursor = after ? { after: { lastActiveAt: isoInput(after.lastActiveAt, "after.lastActiveAt")!, subjectId: after.subjectId } } : {};
        for (const s of await store.listInactive({ before: warn, warned: false, limit, ...cursor })) {
          const status = inactivityStatus(cfg!, s, now);
          if (status?.state !== "warning-due") continue;
          const eraseOn = iso(Math.max(Date.parse(status.periodEnd), now.getTime() + MIN_WARNING_MS));
          const guardian = needsGuardian(s, iso(now.getTime()).slice(0, 10)) ? currentGuardian(s) : undefined;
          out.push({
            subjectId: s.subjectId,
            ...(guardian ? { sendTo: guardian } : {}),
            lastActiveAt: status.lastActiveAt,
            eraseOn,
            notice: warningNotice(config, { lastActiveAt: status.lastActiveAt, eraseOn }),
          });
        }
        return out;
      },

      async markWarned(subjectIds: readonly string[], input: { channel?: string; at?: string } = {}): Promise<number> {
        subjects();
        const at = isoInput(input.at, "at", ctx.now()) ?? nowIso();
        let marked = 0;
        for (const id of new Set(subjectIds)) {
          const saved = await change(id, (s) => {
            const status = inactivityStatus(cfg!, s, at);
            // Only a warning that is due counts: one sent early, or already recorded, changes nothing.
            if (!status || status.state !== "warning-due") return undefined;
            const r = recorded(s);
            return { ...withRecorded(s, { ...r, ...(input.channel !== undefined ? { channel: input.channel } : {}) }), warnedAt: at };
          });
          if (saved) marked++;
        }
        return marked;
      },

      async status(subjectId: string): Promise<InactivityStatus | undefined> {
        const s = await subjects().getSubject(subjectId);
        return s ? inactivityStatus(cfg!, s, ctx.now()) : undefined;
      },
    },

    /** The `inactivity` step of `daily()`. */
    async daily(limit = 1000): Promise<InactivityReport> {
      const report: InactivityReport = { warningsDue: 0, scheduled: 0 };
      const now = ctx.now();
      const { warn, erase } = inactivityBounds(cfg!, now);
      if (warn) {
        for await (const s of scan(false, warn)) {
          if (inactivityStatus(cfg!, s, now)?.state === "warning-due" && ++report.warningsDue >= WARNINGS_DUE_CAP) break;
        }
      }
      if (erase) {
        // Never without a recorded warning: only people warned since their last activity are listed.
        // People already scheduled stay in this list while they remain inactive, so each run reads
        // past them; a store column for it would avoid that if it ever matters.
        for await (const s of scan(true, erase)) {
          if (report.scheduled >= limit) break;
          const status = inactivityStatus(cfg!, s, now);
          if (status?.state !== "erasure-due" && !staleClaim(s, now.getTime())) continue;
          if (await scheduleFor(s, status!.warnedAt!)) report.scheduled++;
        }
      }
      return report;
    },

    async evidence(): Promise<InactivityEvidence> {
      const store = subjects();
      const now = ctx.now();
      const { after, warnBefore } = settings(cfg!);
      const counts = await store.countSubjects();
      const ev: InactivityEvidence = {
        class: cfg!.class,
        after,
        warnBefore,
        keep: [...(cfg!.keep ?? [])],
        tracked: counts.total,
        warningsPending: 0,
        warningsOverdue: 0,
        warningsSent: counts.warned,
        erasureScheduled: 0,
      };
      const { warn } = inactivityBounds(cfg!, now);
      if (warn) {
        for await (const s of scan(false, warn)) {
          const status = inactivityStatus(cfg!, s, now);
          if (status?.state !== "warning-due") continue;
          ev.warningsPending++;
          if (Date.parse(status.periodEnd) - MIN_WARNING_MS < now.getTime()) ev.warningsOverdue++;
        }
      }
      for await (const s of scan(true, iso(now.getTime() + 1))) if (isScheduled(s)) ev.erasureScheduled++;
      return ev;
    },
  };
}

/** For `createDpdp`: the store must keep `dpdp_subjects` when the config uses it. */
export function checkInactivityStore(config: DpdpConfig<string>, store: object): void {
  if (config.inactivity && !isSubjectStore(store)) {
    throw new DpdpError(
      "store-unsupported",
      "config.inactivity needs a store with the dpdp_subjects table: any built-in store (create the dpdp_subjects table on tables from 0.6: see Storage, upgrading from 0.6.x), or your own SubjectStore",
    );
  }
}
