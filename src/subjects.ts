// What dpdp-kit knows about each person beyond their consents: whether they are a child or a person
// with a lawful guardian (Section 9, Rules 10 and 11), and when they last approached you (Rule 8(1)).
// One row per person, in `dpdp_subjects`, used only when the config sets `children` or `inactivity`.

/**
 * - `adult`: 18 or over.
 * - `child`: under 18 (Section 2(f)); a parent consents for them.
 * - `guarded-adult`: a person with disability who has a lawful guardian (Section 9, Rule 11).
 *
 * No status (undefined) means you haven't recorded one.
 */
export type AgeStatus = "adult" | "child" | "guarded-adult";

/** One person's row. Times are ISO 8601 in UTC; `adultOn` is a date (`YYYY-MM-DD`). */
export interface Subject {
  subjectId: string;
  ageStatus?: AgeStatus;
  /** The day a child turns 18. Kept instead of the date of birth, which dpdp-kit doesn't need. */
  adultOn?: string;
  /** The person who consents for them: a child's parent, or a lawful guardian. */
  guardianId?: string;
  /** When they last approached you or exercised their rights (Rule 8(1)). Moved only by `touchSubject`. */
  lastActiveAt?: string;
  /** When you last warned them of inactivity erasure (Rule 8(2)). A warning counts while it is later than `lastActiveAt`. */
  warnedAt?: string;
  /** Everything else, as JSON: how the age was established, the guardian's verification and its history. */
  data: Record<string, unknown>;
  /** Goes up by one on each `putSubject`, so two writers can't overwrite each other. */
  version: number;
  updatedAt: string;
}

/** What `putSubject` writes: every column except the ones the store keeps. */
export type SubjectWrite = Omit<Subject, "lastActiveAt" | "version" | "updatedAt">;

/** Where a page of `listInactive` ended: its last row's `lastActiveAt` and `subjectId`. */
export interface InactiveCursor {
  lastActiveAt: string;
  subjectId: string;
}

export interface SubjectCounts {
  total: number;
  adult: number;
  child: number;
  guardedAdult: number;
  /** No age status recorded. */
  unknown: number;
  /** Warned of inactivity erasure and not active since. */
  warned: number;
}

/**
 * Where per-person status is kept. The built-in stores are all one (table or collection
 * `dpdp_subjects`, created by `DPDP_DDL`, or by `MIGRATE_0_6_DDL` on tables from 0.6 or earlier).
 */
export interface SubjectStore {
  getSubject(subjectId: string): Promise<Subject | undefined>;
  /**
   * Save a person's row. With `expectedVersion` undefined, create it, and return false if it exists.
   * Otherwise replace it only if its version is still `expectedVersion`, and return false if not;
   * dpdp-kit then reads it again and retries. Never changes `lastActiveAt`.
   */
  putSubject(subject: SubjectWrite, expectedVersion: number | undefined, at: string): Promise<boolean>;
  /**
   * Record that the person approached you at `at`, creating their row if needed. Never moves
   * `lastActiveAt` back, and changes nothing else (not even `version`).
   */
  touchSubject(subjectId: string, at: string): Promise<void>;
  /**
   * People last active before `before`, least recently active first. `warned: true` lists only those
   * warned since; `false` only those not. `after`, the last row of the previous page, continues the
   * list from just after it.
   */
  listInactive(filter: { before: string; warned: boolean; limit: number; after?: InactiveCursor }): Promise<Subject[]>;
  /** The people this guardian consents for, by id. */
  listWards(guardianId: string): Promise<Subject[]>;
  /** Children (`ageStatus: "child"`) whose `adultOn` is on or before `on` (`YYYY-MM-DD`), by `adultOn`, then id. */
  listComingOfAge(filter: { on: string; limit: number }): Promise<Subject[]>;
  countSubjects(): Promise<SubjectCounts>;
  /**
   * Remove the person's row, when their account is deleted: their age status, guardian link and
   * activity go with it. True when there was one.
   */
  deleteSubject(subjectId: string): Promise<boolean>;
  /** How many people have each age status and basis (`data.age.basis`, e.g. `"self-declared"`). For the evidence report. */
  countAgeBases(): Promise<AgeBasisCount[]>;
  /** People with a guardian whose latest check succeeded, by method (`data.guardian.verified.method`). */
  countVerifiedGuardians(): Promise<Record<string, number>>;
}

/** Rows of `countVerifiedGuardians` from the database, as an object. */
export const byMethod = (rows: ReadonlyArray<{ method?: unknown; count: unknown }>): Record<string, number> =>
  Object.fromEntries(rows.filter((r) => typeof r.method === "string").map((r) => [r.method as string, Number(r.count)]).sort(([a], [b]) => (a! < b! ? -1 : 1)));

/** One row of `countAgeBases`. A missing status or basis means none was recorded. */
export interface AgeBasisCount {
  ageStatus?: AgeStatus;
  basis?: string;
  count: number;
}

/** Rows of `countAgeBases` from the database, cleaned and in a stable order. */
export function ageBases(rows: ReadonlyArray<{ ageStatus?: unknown; basis?: unknown; count: unknown }>): AgeBasisCount[] {
  return rows
    .map((r) => ({
      ...(typeof r.ageStatus === "string" ? { ageStatus: r.ageStatus as AgeStatus } : {}),
      ...(typeof r.basis === "string" ? { basis: r.basis } : {}),
      count: Number(r.count),
    }))
    .sort((a, b) => {
      const x = `${a.ageStatus ?? ""}\u0000${a.basis ?? ""}`;
      const y = `${b.ageStatus ?? ""}\u0000${b.basis ?? ""}`;
      return x < y ? -1 : x > y ? 1 : 0;
    });
}

export function isSubjectStore(store: object): store is SubjectStore {
  const s = store as Partial<SubjectStore>;
  return typeof s.getSubject === "function" && typeof s.putSubject === "function" && typeof s.touchSubject === "function";
}

/** Whether a warning recorded on this row still counts: given after their last activity. */
export const warnedSinceActive = (s: Pick<Subject, "warnedAt" | "lastActiveAt">): boolean =>
  s.warnedAt !== undefined && (s.lastActiveAt === undefined || Date.parse(s.warnedAt) > Date.parse(s.lastActiveAt));

/** Sort order of `listComingOfAge`: earliest `adultOn` first, then by id. */
export function byAdultOn(a: Subject, b: Subject): number {
  const x = `${a.adultOn ?? ""}\u0000${a.subjectId}`;
  const y = `${b.adultOn ?? ""}\u0000${b.subjectId}`;
  return x < y ? -1 : x > y ? 1 : 0;
}

/** Sort order of `listInactive`: least recently active first, then by id. */
export function byActivity(a: Subject, b: Subject): number {
  const d = Date.parse(a.lastActiveAt ?? "") - Date.parse(b.lastActiveAt ?? "");
  return Number.isNaN(d) || d === 0 ? (a.subjectId < b.subjectId ? -1 : a.subjectId > b.subjectId ? 1 : 0) : d;
}
