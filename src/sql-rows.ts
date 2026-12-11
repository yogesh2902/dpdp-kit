// Rows of dpdp-kit's tables, read and written the same way by every SQL store (Postgres, SQLite,
// MySQL), so each record comes back exactly as it was saved.
import type { AccessEntry } from "./access.js";
import type { Breach, BreachNotice } from "./breach.js";
import type { NoticeLanguage } from "./languages.js";
import type { ErasureTask, RightsRequest } from "./records.js";
import type { ConsentEvent } from "./store.js";
import type { AgeStatus, Subject, SubjectWrite } from "./subjects.js";

export type Row = Record<string, unknown>;
/** Columns with their Postgres types; the SQLite and MySQL stores use the names. */
export type Columns = ReadonlyArray<readonly [column: string, type: string]>;

export const iso = (v: unknown): string | undefined => (v === null || v === undefined ? undefined : new Date(v as string | Date).toISOString());
export const num = (v: unknown): number => Number(v ?? 0);
export const json = <T>(v: unknown): T => (typeof v === "string" ? (JSON.parse(v) as T) : (v as T));
export const optJson = <T>(v: unknown): T | undefined => (v === null || v === undefined ? undefined : json<T>(v));
export const optText = (v: unknown): string | undefined => (v === null || v === undefined ? undefined : String(v));
export const jsonParam = (v: unknown) => (v === undefined || v === null ? null : JSON.stringify(v));
/** Drop undefined values, so optional properties are absent rather than undefined. */
export const defined = <T>(o: Record<string, unknown>): T => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;

/** Unique violations look different per client: pg and PGlite set code 23505, Prisma wraps it in `meta`. */
export function isUniqueViolation(err: unknown): boolean {
  for (let e: unknown = err, depth = 0; e && depth < 5; depth++) {
    const x = e as { code?: unknown; errno?: unknown; meta?: { code?: unknown }; message?: unknown; cause?: unknown };
    // Postgres 23505; MySQL ER_DUP_ENTRY (1062); SQLite "UNIQUE constraint failed".
    if (x.code === "23505" || x.meta?.code === "23505" || x.code === "ER_DUP_ENTRY" || x.errno === 1062 || x.meta?.code === "1062") return true;
    if (typeof x.message === "string" && /\b23505\b|unique constraint|duplicate key|duplicate entry/i.test(x.message)) return true;
    e = x.cause;
  }
  return false;
}

export const eventFromRow = (r: Row): ConsentEvent =>
  defined<ConsentEvent>({
    subjectId: String(r.subject_id),
    seq: num(r.seq),
    action: r.action,
    purposes: json<string[]>(r.purposes),
    noticeVersion: optText(r.notice_version),
    language: optText(r.language) as NoticeLanguage | undefined,
    channel: optText(r.channel),
    evidence: optJson(r.evidence),
    at: iso(r.at),
    prevHash: optText(r.prev_hash) ?? null,
    hash: String(r.hash),
  });

export const requestFromRow = (r: Row): RightsRequest =>
  defined<RightsRequest>({
    id: String(r.id),
    subjectId: String(r.subject_id),
    type: r.type,
    status: r.status,
    openedAt: iso(r.opened_at),
    dueAt: iso(r.due_at),
    closedAt: iso(r.closed_at),
    details: optJson(r.details),
    history: json(r.history),
  });

export const taskFromRow = (r: Row): ErasureTask =>
  defined<ErasureTask>({
    id: String(r.id),
    subjectId: String(r.subject_id),
    reason: r.reason,
    kind: r.kind,
    table: optText(r.table_key),
    fields: optJson(r.fields),
    processor: optText(r.processor),
    purposes: optJson(r.purposes),
    createdAt: iso(r.created_at),
    dueAt: iso(r.due_at),
    status: r.status,
    attempts: num(r.attempts),
    claimedAt: iso(r.claimed_at),
    doneAt: iso(r.done_at),
    affected: r.affected === null || r.affected === undefined ? undefined : num(r.affected),
    lastError: optText(r.last_error),
    note: optText(r.note),
  });

export const accessFromRow = (r: Row): AccessEntry =>
  defined<AccessEntry>({
    id: String(r.id),
    at: iso(r.at),
    actor: String(r.actor),
    subjectId: String(r.subject_id),
    action: r.action,
    purpose: String(r.purpose),
    fields: optJson(r.fields),
    outOfPurpose: optJson(r.out_of_purpose),
    reason: optText(r.reason),
    evidence: optJson(r.evidence),
  });

export const noticeFromRow = (r: Row): BreachNotice =>
  defined<BreachNotice>({
    breachId: String(r.breach_id),
    subjectId: String(r.subject_id),
    status: r.status,
    addedAt: iso(r.added_at),
    sentAt: iso(r.sent_at),
    channel: optText(r.channel),
  });

export const EVENT_COLUMNS: Columns = [
  ["subject_id", "text"], ["seq", "int"], ["action", "text"], ["purposes", "jsonb"], ["notice_version", "text"], ["language", "text"],
  ["channel", "text"], ["evidence", "jsonb"], ["at", "timestamptz"], ["prev_hash", "text"], ["hash", "text"],
];
export const eventValues = (e: ConsentEvent): unknown[] => [
  e.subjectId, e.seq, e.action, JSON.stringify(e.purposes), e.noticeVersion ?? null, e.language ?? null, e.channel ?? null,
  jsonParam(e.evidence), e.at, e.prevHash, e.hash,
];

export const REQUEST_COLUMNS: Columns = [
  ["id", "text"], ["subject_id", "text"], ["type", "text"], ["status", "text"], ["opened_at", "timestamptz"], ["due_at", "timestamptz"],
  ["closed_at", "timestamptz"], ["details", "jsonb"], ["history", "jsonb"],
];
export const requestValues = (r: RightsRequest): unknown[] => [
  r.id, r.subjectId, r.type, r.status, r.openedAt, r.dueAt, r.closedAt ?? null, jsonParam(r.details), JSON.stringify(r.history),
];

export const TASK_COLUMNS: Columns = [
  ["id", "text"], ["subject_id", "text"], ["reason", "text"], ["kind", "text"], ["table_key", "text"], ["fields", "jsonb"],
  ["processor", "text"], ["purposes", "jsonb"], ["created_at", "timestamptz"], ["due_at", "timestamptz"], ["status", "text"],
  ["attempts", "int"], ["claimed_at", "timestamptz"], ["done_at", "timestamptz"], ["affected", "int"], ["last_error", "text"], ["note", "text"],
];
export const taskValues = (t: ErasureTask): unknown[] => [
  t.id, t.subjectId, t.reason, t.kind, t.table ?? null, jsonParam(t.fields), t.processor ?? null, jsonParam(t.purposes),
  t.createdAt, t.dueAt, t.status, t.attempts, t.claimedAt ?? null, t.doneAt ?? null, t.affected ?? null, t.lastError ?? null, t.note ?? null,
];

export const ACCESS_COLUMNS: Columns = [
  ["id", "text"], ["at", "timestamptz"], ["actor", "text"], ["subject_id", "text"], ["action", "text"], ["purpose", "text"],
  ["fields", "jsonb"], ["out_of_purpose", "jsonb"], ["reason", "text"], ["evidence", "jsonb"],
];
export const accessValues = (e: AccessEntry): unknown[] => [
  e.id, e.at, e.actor, e.subjectId, e.action, e.purpose, jsonParam(e.fields), jsonParam(e.outOfPurpose), e.reason ?? null, jsonParam(e.evidence),
];

export const BREACH_COLUMNS: Columns = [["id", "text"], ["status", "text"], ["aware_at", "timestamptz"], ["report_due_at", "timestamptz"], ["data", "jsonb"]];
export const breachValues = (b: Breach): unknown[] => [b.id, b.status, b.awareAt, b.reportDueAt, JSON.stringify(b)];

export const NOTICE_COLUMNS: Columns = [
  ["breach_id", "text"], ["subject_id", "text"], ["status", "text"], ["added_at", "timestamptz"], ["sent_at", "timestamptz"], ["channel", "text"],
];

export const SUBJECT_COLUMNS: Columns = [
  ["subject_id", "text"], ["age_status", "text"], ["adult_on", "text"], ["guardian_id", "text"], ["last_active_at", "timestamptz"],
  ["warned_at", "timestamptz"], ["data", "jsonb"], ["version", "int"], ["updated_at", "timestamptz"],
];
/** The columns `putSubject` writes, in `SUBJECT_COLUMNS` order without `last_active_at`. */
export const SUBJECT_WRITE_COLUMNS: Columns = SUBJECT_COLUMNS.filter(([c]) => c !== "last_active_at");
export const subjectWriteValues = (s: SubjectWrite, version: number, at: string): unknown[] => [
  s.subjectId, s.ageStatus ?? null, s.adultOn ?? null, s.guardianId ?? null, s.warnedAt ?? null, JSON.stringify(s.data ?? {}), version, at,
];
export const subjectFromRow = (r: Row): Subject =>
  defined<Subject>({
    subjectId: String(r.subject_id),
    ageStatus: optText(r.age_status) as AgeStatus | undefined,
    adultOn: optText(r.adult_on),
    guardianId: optText(r.guardian_id),
    lastActiveAt: iso(r.last_active_at),
    warnedAt: iso(r.warned_at),
    data: json<Record<string, unknown>>(r.data) ?? {},
    version: num(r.version),
    updatedAt: iso(r.updated_at),
  });
/** `countSubjects` from one row of counts (`total`, `adult`, `child`, `guarded`, `warned`). */
export const subjectCountsFromRow = (r: Row | undefined) => {
  const total = num(r?.total);
  const adult = num(r?.adult);
  const child = num(r?.child);
  const guardedAdult = num(r?.guarded);
  return { total, adult, child, guardedAdult, unknown: total - adult - child - guardedAdult, warned: num(r?.warned) };
};

// ---- Statements shared by the SQLite and MySQL stores (written with $1, $2…) ----

/** Whether a `dpdp_subjects` row's inactivity warning still counts: given after their last activity. */
export const WARNED_SQL = `(warned_at IS NOT NULL AND (last_active_at IS NULL OR warned_at > last_active_at))`;
/** `countSubjects` as one row, read by `subjectCountsFromRow`. */
export const SUBJECT_COUNTS_SQL = `SELECT count(*) AS total,
  COALESCE(SUM(CASE WHEN age_status = 'adult' THEN 1 ELSE 0 END), 0) AS adult,
  COALESCE(SUM(CASE WHEN age_status = 'child' THEN 1 ELSE 0 END), 0) AS child,
  COALESCE(SUM(CASE WHEN age_status = 'guarded-adult' THEN 1 ELSE 0 END), 0) AS guarded,
  COALESCE(SUM(CASE WHEN ${WARNED_SQL} THEN 1 ELSE 0 END), 0) AS warned
FROM dpdp_subjects`;

/**
 * The statements use `$1`, `$2`… so a value can appear twice; SQLite and MySQL drivers take `?`, so
 * each becomes `?` with its value repeated in order.
 */
export function positional(sql: string, params: readonly unknown[]): [string, unknown[]] {
  const out: unknown[] = [];
  const text = sql.replace(/\$(\d+)/g, (_, n: string) => {
    out.push(params[Number(n) - 1]);
    return "?";
  });
  return [text, out];
}

/** `INSERT INTO table (columns) VALUES ($1, …), (…)` for `rows` rows. */
export const insertSql = (table: string, cols: Columns, rows = 1) =>
  `INSERT INTO ${table} (${cols.map(([c]) => c).join(", ")}) VALUES ${Array.from({ length: rows }, (_, r) => `(${cols.map((_c, i) => `$${r * cols.length + i + 1}`).join(", ")})`).join(", ")}`;

/** `UPDATE table SET column = $2, … WHERE id = $1`, for tables whose first column is the id. */
export const updateSql = (table: string, cols: Columns) =>
  `UPDATE ${table} SET ${cols
    .slice(1)
    .map(([c], i) => `${c} = $${i + 2}`)
    .join(", ")} WHERE ${cols[0]![0]} = $1`;

/** Rows per statement, under SQLite's 32,766 and MySQL's 65,535 parameters. */
export const batchSize = (cols: Columns) => Math.floor(30_000 / cols.length);

/** Tasks a runner may pick up now (see `TaskStore.dueTasks`): $1 now, $2 staleBefore, $3 maxAttempts. */
export const RUNNABLE = `due_at <= $1 AND (status = 'pending' OR (status = 'failed' AND attempts < $3) OR (status = 'running' AND claimed_at < $2))`;

/** Access log filters: $1 subject, $2 actor, $3 purpose, $4 from, $5 to (each NULL for any). */
export const ACCESS_WHERE = `($1 IS NULL OR subject_id = $1) AND ($2 IS NULL OR actor = $2) AND ($3 IS NULL OR purpose = $3) AND ($4 IS NULL OR at >= $4) AND ($5 IS NULL OR at < $5)`;

/** BigInt values as numbers, or text when too big, so rows serialise to JSON. */
export const plainRow = (row: Row) =>
  Object.fromEntries(Object.entries(row).map(([k, v]) => [k, typeof v === "bigint" ? (Number.isSafeInteger(Number(v)) ? Number(v) : v.toString()) : v]));

/**
 * A table name's parts: `auth.users` → `["auth", "users"]`. A part in `quote` characters keeps any
 * dots in it, so `"my.table"` is one name, and `"auth"."users"` is the same as `auth.users`.
 */
export function nameParts(name: string, quote: '"' | "`"): string[] {
  const parts: string[] = [];
  let i = 0;
  for (;;) {
    let part = "";
    if (name[i] === quote) {
      for (i++; i < name.length; i++) {
        if (name[i] === quote && name[i + 1] === quote) part += name[++i];
        else if (name[i] === quote) {
          i++;
          break;
        } else part += name[i];
      }
    } else {
      const dot = name.indexOf(".", i);
      part = name.slice(i, dot < 0 ? name.length : dot);
      i = dot < 0 ? name.length : dot;
    }
    parts.push(part);
    if (name[i] !== ".") return parts;
    i++;
  }
}

/** A table name as SQL, each part quoted: `auth.users` → `"auth"."users"`, or `` `shop`.`orders` `` in MySQL. */
export const tableIdent = (name: string, quote: '"' | "`") =>
  nameParts(name, quote)
    .map((part) => `${quote}${part.replaceAll(quote, quote + quote)}${quote}`)
    .join(".");
