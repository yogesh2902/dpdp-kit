import type { AccessEntry, AccessLogStore } from "./access.js";
import type { Breach, BreachNotice, BreachStore } from "./breach.js";
import { SeqConflictError } from "./errors.js";
import type { NoticeLanguage } from "./languages.js";
import type { NoticeStore, SavedNotice } from "./notice.js";
import { type StatsStore, statsFromEvents } from "./stats.js";
import { type ErasureTask, isRunnable, type RequestStore, type RightsRequest, type TaskStore } from "./records.js";
import { ageBases, byActivity, byMethod, byAdultOn, type Subject, type SubjectStore, warnedSinceActive } from "./subjects.js";

/**
 * - `grant` / `withdraw`: consent for consent purposes (Section 6).
 * - `object` / `lift-objection`: the person says they don't want their data used for a Section 7(a)
 *   legitimate use, or changes their mind.
 */
export type ConsentAction = "grant" | "withdraw" | "object" | "lift-objection";

/** One entry in a person's consent record. Entries are only ever added, never changed. */
export interface ConsentEvent {
  subjectId: string;
  /** 1, 2, 3… per subject. */
  seq: number;
  action: ConsentAction;
  purposes: string[];
  /** Version of the notice the person saw, e.g. `"2026-11"`. */
  noticeVersion?: string;
  language?: NoticeLanguage;
  /** Where it happened, e.g. `"web"`, `"android"`, `"call-centre"`. */
  channel?: string;
  /** Proof of the action, e.g. IP address, user agent, form id. */
  evidence?: Record<string, string>;
  /** ISO 8601 timestamp. */
  at: string;
  /** Hash of the previous event for this subject (`null` for the first). */
  prevHash: string | null;
  /** sha256 over this event's fields and `prevHash`. */
  hash: string;
}

/**
 * Where consent events are kept. Implement this to use any database.
 * `insert` must reject a duplicate (subjectId, seq) by throwing `SeqConflictError`, usually via
 * a primary key or unique index on those two columns.
 */
export interface ConsentStore {
  lastEvent(subjectId: string): Promise<ConsentEvent | undefined>;
  insert(event: ConsentEvent): Promise<void>;
  /** All events for a subject, oldest first. */
  events(subjectId: string): Promise<ConsentEvent[]>;
}

/** A store that also keeps rights requests and erasure tasks. Both built-in stores are one. */
export type DpdpStore = ConsentStore & RequestStore & TaskStore;

/** Whether a store can keep rights requests and erasure tasks too (custom stores may not). */
export function isDpdpStore(store: ConsentStore): store is DpdpStore {
  const s = store as Partial<DpdpStore>;
  return typeof s.insertRequest === "function" && typeof s.insertTasks === "function";
}

/** Keeps everything in memory. For tests and trying the library out; everything is lost on restart. */
export function memoryStore(): DpdpStore &
  AccessLogStore &
  BreachStore &
  NoticeStore &
  StatsStore &
  SubjectStore & {
    readonly all: Map<string, ConsentEvent[]>;
    readonly requests: Map<string, RightsRequest>;
    readonly tasks: Map<string, ErasureTask>;
    readonly accessLog: AccessEntry[];
    readonly breaches: Map<string, Breach>;
    readonly notices: Map<string, BreachNotice>;
    readonly privacyNotices: Map<string, SavedNotice>;
    readonly subjects: Map<string, Subject>;
  } {
  const subjects = new Map<string, Subject>();
  const privacyNotices = new Map<string, SavedNotice>();
  const privacyKey = (version: string, language: string, kind: string) => `${version}\u0000${language}\u0000${kind}`;
  const all = new Map<string, ConsentEvent[]>();
  const requests = new Map<string, RightsRequest>();
  const tasks = new Map<string, ErasureTask>();
  const accessLog: AccessEntry[] = [];
  const breaches = new Map<string, Breach>();
  const notices = new Map<string, BreachNotice>();
  const noticeKey = (breachId: string, subjectId: string) => `${breachId}\u0000${subjectId}`;
  const noticesOf = (breachId: string) => [...notices.values()].filter((n) => n.breachId === breachId);
  const byDue = (a: ErasureTask, b: ErasureTask) => (a.dueAt < b.dueAt ? -1 : a.dueAt > b.dueAt ? 1 : 0);
  return {
    all,
    requests,
    tasks,
    accessLog,
    breaches,
    notices,
    privacyNotices,
    subjects,

    async getSubject(subjectId) {
      const s = subjects.get(subjectId);
      return s && structuredClone(s);
    },
    async putSubject(subject, expectedVersion, at) {
      const stored = subjects.get(subject.subjectId);
      if (expectedVersion === undefined ? stored !== undefined : stored?.version !== expectedVersion) return false;
      // Only the columns `putSubject` writes, even if the caller passed a whole row.
      const { lastActiveAt: _active, version: _version, updatedAt: _updated, ...write } = structuredClone(subject) as Subject;
      const next: Subject = { ...write, version: (stored?.version ?? 0) + 1, updatedAt: at };
      if (stored?.lastActiveAt !== undefined) next.lastActiveAt = stored.lastActiveAt;
      subjects.set(subject.subjectId, next);
      return true;
    },
    async touchSubject(subjectId, at) {
      const stored = subjects.get(subjectId);
      if (!stored) subjects.set(subjectId, { subjectId, lastActiveAt: at, data: {}, version: 1, updatedAt: at });
      else if (stored.lastActiveAt === undefined || Date.parse(at) > Date.parse(stored.lastActiveAt)) stored.lastActiveAt = at;
    },
    async listInactive(filter) {
      return [...subjects.values()]
        .filter((s) => s.lastActiveAt !== undefined && Date.parse(s.lastActiveAt) < Date.parse(filter.before) && warnedSinceActive(s) === filter.warned)
        .filter((s) => !filter.after || byActivity(s, { ...s, ...filter.after }) > 0)
        .sort(byActivity)
        .slice(0, filter.limit)
        .map((s) => structuredClone(s));
    },
    async listWards(guardianId) {
      return [...subjects.values()]
        .filter((s) => s.guardianId === guardianId)
        .sort((a, b) => (a.subjectId < b.subjectId ? -1 : a.subjectId > b.subjectId ? 1 : 0))
        .map((s) => structuredClone(s));
    },
    async deleteSubject(subjectId) {
      return subjects.delete(subjectId);
    },
    async listComingOfAge(filter) {
      return [...subjects.values()]
        .filter((s) => s.ageStatus === "child" && s.adultOn !== undefined && s.adultOn <= filter.on)
        .sort(byAdultOn)
        .slice(0, filter.limit)
        .map((s) => structuredClone(s));
    },
    async countVerifiedGuardians() {
      const counts: Record<string, number> = {};
      for (const s of subjects.values()) {
        const method = (s.data.guardian as { verified?: { method?: unknown } } | undefined)?.verified?.method;
        if (s.guardianId !== undefined && typeof method === "string") counts[method] = (counts[method] ?? 0) + 1;
      }
      return byMethod(Object.entries(counts).map(([method, count]) => ({ method, count })));
    },
    async countAgeBases() {
      const counts = new Map<string, { ageStatus?: string; basis?: unknown; count: number }>();
      for (const s of subjects.values()) {
        const basis = (s.data.age as { basis?: unknown } | undefined)?.basis;
        const key = `${s.ageStatus ?? ""}\u0000${typeof basis === "string" ? basis : ""}`;
        const row = counts.get(key) ?? { ...(s.ageStatus ? { ageStatus: s.ageStatus } : {}), basis, count: 0 };
        row.count++;
        counts.set(key, row);
      }
      return ageBases([...counts.values()]);
    },
    async countSubjects() {
      const counts = { total: 0, adult: 0, child: 0, guardedAdult: 0, unknown: 0, warned: 0 };
      for (const s of subjects.values()) {
        counts.total++;
        if (s.ageStatus === "adult") counts.adult++;
        else if (s.ageStatus === "child") counts.child++;
        else if (s.ageStatus === "guarded-adult") counts.guardedAdult++;
        else counts.unknown++;
        if (warnedSinceActive(s)) counts.warned++;
      }
      return counts;
    },

    async consentStats(from, to) {
      return statsFromEvents(all.values(), from, to);
    },
    async taskCounts(now) {
      const counts = { byStatus: {} as Record<string, number>, late: 0 };
      for (const t of tasks.values()) {
        counts.byStatus[t.status] = (counts.byStatus[t.status] ?? 0) + 1;
        if ((t.status === "pending" || t.status === "failed") && t.dueAt < now) counts.late++;
      }
      return counts;
    },

    async savePrivacyNotice(notice, at) {
      const key = privacyKey(notice.version, notice.language, notice.kind);
      if (privacyNotices.has(key)) return false;
      privacyNotices.set(key, { notice: structuredClone(notice), firstShownAt: at });
      return true;
    },
    async getPrivacyNotice(version, language, kind) {
      const n = privacyNotices.get(privacyKey(version, language, kind));
      return n && structuredClone(n);
    },
    async listPrivacyNotices() {
      return [...privacyNotices.values()]
        .sort((a, b) => (a.firstShownAt < b.firstShownAt ? -1 : a.firstShownAt > b.firstShownAt ? 1 : 0))
        .map((n) => structuredClone(n));
    },

    async insertBreach(breach) {
      breaches.set(breach.id, structuredClone(breach));
    },
    async getBreach(id) {
      const b = breaches.get(id);
      return b && structuredClone(b);
    },
    async updateBreach(breach) {
      const stored = breaches.get(breach.id);
      if (!stored || stored.history.length !== breach.history.length - 1) return false;
      breaches.set(breach.id, structuredClone(breach));
      return true;
    },
    async listBreaches(filter) {
      return [...breaches.values()]
        .filter((b) => !filter.status || b.status === filter.status)
        .sort((a, b) => (a.awareAt < b.awareAt ? 1 : a.awareAt > b.awareAt ? -1 : 0))
        .map((b) => structuredClone(b));
    },
    async addNotices(list) {
      let added = 0;
      for (const n of list) {
        const key = noticeKey(n.breachId, n.subjectId);
        if (notices.has(key)) continue;
        notices.set(key, structuredClone(n));
        added++;
      }
      return added;
    },
    async markNotices(breachId, subjectIds, sentAt, channel) {
      let changed = 0;
      for (const subjectId of subjectIds) {
        const n = notices.get(noticeKey(breachId, subjectId));
        if (!n || n.status === "sent") continue;
        notices.set(noticeKey(breachId, subjectId), { ...n, status: "sent", sentAt, ...(channel !== undefined ? { channel } : {}) });
        changed++;
      }
      return changed;
    },
    async listNotices(breachId, filter) {
      const list = noticesOf(breachId)
        .filter((n) => !filter.status || n.status === filter.status)
        .sort((a, b) => (a.addedAt < b.addedAt ? -1 : a.addedAt > b.addedAt ? 1 : 0))
        .map((n) => structuredClone(n));
      return filter.limit === undefined ? list : list.slice(0, filter.limit);
    },
    async countNotices(breachId) {
      const list = noticesOf(breachId);
      const sentTimes = list.flatMap((n) => (n.sentAt ? [n.sentAt] : [])).sort();
      return {
        total: list.length,
        sent: sentTimes.length,
        ...(sentTimes.length ? { firstSentAt: sentTimes[0]!, lastSentAt: sentTimes[sentTimes.length - 1]! } : {}),
      };
    },

    async insertAccess(entries) {
      for (const e of entries) accessLog.push(structuredClone(e));
    },
    async accessSubjects(filter) {
      return [...new Set((await this.listAccess(filter)).map((e) => e.subjectId))];
    },
    async listAccess(filter) {
      const list = accessLog
        .filter(
          (e) =>
            (!filter.subjectId || e.subjectId === filter.subjectId) &&
            (!filter.actor || e.actor === filter.actor) &&
            (!filter.purpose || e.purpose === filter.purpose) &&
            (!filter.from || e.at >= filter.from) &&
            (!filter.to || e.at < filter.to),
        )
        .sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0))
        .map((e) => structuredClone(e));
      return filter.limit === undefined ? list : list.slice(0, filter.limit);
    },
    async pruneAccess(before) {
      const keep = accessLog.filter((e) => e.at >= before);
      const deleted = accessLog.length - keep.length;
      accessLog.splice(0, accessLog.length, ...keep);
      return deleted;
    },

    async insertRequest(request) {
      requests.set(request.id, structuredClone(request));
    },
    async getRequest(id) {
      const r = requests.get(id);
      return r && structuredClone(r);
    },
    async updateRequest(request) {
      requests.set(request.id, structuredClone(request));
    },
    async listRequests(filter) {
      return [...requests.values()]
        .filter((r) => (!filter.subjectId || r.subjectId === filter.subjectId) && (!filter.status || r.status === filter.status))
        .sort((a, b) => (a.openedAt < b.openedAt ? -1 : 1))
        .map((r) => structuredClone(r));
    },

    async insertTasks(list) {
      for (const t of list) tasks.set(t.id, structuredClone(t));
    },
    async dueTasks({ limit, ...when }) {
      return [...tasks.values()]
        .filter((t) => isRunnable(t, when))
        .sort(byDue)
        .slice(0, limit)
        .map((t) => structuredClone(t));
    },
    async claimTask({ id, ...when }) {
      const t = tasks.get(id);
      if (!t || !isRunnable(t, when)) return false;
      tasks.set(id, { ...t, status: "running", claimedAt: when.now });
      return true;
    },
    async updateTask(task) {
      tasks.set(task.id, structuredClone(task));
    },
    async getTask(id) {
      const t = tasks.get(id);
      return t && structuredClone(t);
    },
    async listTasks(filter) {
      return [...tasks.values()]
        .filter((t) => (!filter.subjectId || t.subjectId === filter.subjectId) && (!filter.status || t.status === filter.status))
        .sort(byDue)
        .map((t) => structuredClone(t));
    },

    async lastEvent(subjectId) {
      const list = all.get(subjectId);
      return list?.[list.length - 1];
    },
    async insert(event) {
      const list = all.get(event.subjectId) ?? [];
      if (list.some((e) => e.seq === event.seq)) throw new SeqConflictError(event.subjectId, event.seq);
      list.push(structuredClone(event));
      list.sort((a, b) => a.seq - b.seq);
      all.set(event.subjectId, list);
    },
    async events(subjectId) {
      return structuredClone(all.get(subjectId) ?? []);
    },
  };
}

/**
 * Purposes whose latest event is a grant: the person's consent state. Pass `until` (ISO 8601) for
 * the state at that moment, counting only events at or before it.
 */
export function grantedPurposes(events: readonly ConsentEvent[], until?: string): Set<string> {
  const granted = new Set<string>();
  for (const e of events) {
    if (until !== undefined && e.at > until) break;
    for (const p of e.purposes) {
      if (e.action === "grant") granted.add(p);
      else if (e.action === "withdraw") granted.delete(p);
    }
  }
  return granted;
}

/**
 * Section 7(a) purposes the person has objected to and not changed their mind about. Pass `until`
 * (ISO 8601) for the state at that moment.
 */
export function objectedPurposes(events: readonly ConsentEvent[], until?: string): Set<string> {
  const objected = new Set<string>();
  for (const e of events) {
    if (until !== undefined && e.at > until) break;
    for (const p of e.purposes) {
      if (e.action === "object") objected.add(p);
      else if (e.action === "lift-objection") objected.delete(p);
    }
  }
  return objected;
}
