// Proof after deletion: look for what's left of a person once their erasure ran. Reports say where
// and how much, never the data itself.
import { type DpdpConfig, erasedValue, type PersonalField } from "./config.js";
import type { DataAccess } from "./data-access.js";
import { type FileAccess, personFolder } from "./files.js";
import { guessPersonal } from "./personal.js";
import type { ErasureTask, TaskKind, TaskStatus } from "./records.js";

/** Personal data still there after erasure. */
export interface LeftBehind {
  /** The data map key: `"games_white.white_name"`, or `"files.avatars"`. */
  field: string;
  /** Rows, or files. */
  count: number;
  /**
   * `true`: the rows still point at the person. `false`: nothing says whose they are any more (an
   * `ON DELETE SET NULL` cleared it), and they were found because they hold the same value.
   */
  linked: boolean;
}

/** What `erasure.verify()` found. It names fields and counts rows, and never holds the data itself. */
export interface ErasureCheck {
  subjectId: string;
  /** ISO 8601. */
  checkedAt: string;
  /** Nothing is left that should be gone, every search worked, and no task has failed. */
  ok: boolean;
  left: LeftBehind[];
  /** Tasks still to come, such as a legal hold's. What they cover isn't in `left`. */
  waiting: Array<{ kind: TaskKind; status: TaskStatus; dueAt: string; table?: string; processor?: string }>;
  /** Data map keys that couldn't be searched, so nothing is known about them. */
  unchecked: string[];
}

/** A value the person had, and the field it came from. Kept in memory only. */
export interface KnownValue {
  /** `"users.email"`. */
  field: string;
  value: string;
}

export interface CheckInput {
  config: DpdpConfig<string>;
  data: DataAccess;
  files: FileAccess | undefined;
  /** The person's erasure tasks, of any status. */
  tasks: readonly ErasureTask[];
  subjectId: string;
  known: readonly KnownValue[];
  now: string;
}

/** Contact details and names are copied into other tables. A category such as `behavioural` can't tell one person from another. */
const searchable = (def: PersonalField<string> | undefined) => (def?.category === "contact" || def?.category === "identity") && !def.protect;

const matched = (field: string) => guessPersonal(field.slice(field.indexOf(".") + 1))?.matched;

/**
 * Whether a value from one field could be copied in another: names in names, emails in emails. A
 * phone number isn't looked for in an email column.
 */
function comparable(from: string, fromDef: PersonalField<string>, to: string, toDef: PersonalField<string>): boolean {
  if (!searchable(toDef) || fromDef.category !== toDef.category) return false;
  return toDef.category === "identity" ? true : matched(from) === matched(to);
}

const fieldDef = (config: DpdpConfig<string>, key: string) => {
  const dot = key.indexOf(".");
  return config.data[key.slice(0, dot)]?.fields[key.slice(dot + 1)];
};

/** The person's own names and contact details in one data map table, to look for after it's gone. */
export async function knownValues(config: DpdpConfig<string>, data: DataAccess, key: string, subjectId: string): Promise<KnownValue[]> {
  const def = config.data[key];
  const fields = Object.keys(def?.fields ?? {}).filter((f) => searchable(def!.fields[f]));
  if (!def || fields.length === 0) return [];
  const rows = await data.read(def.table, def.subject, subjectId, fields);
  return rows.flatMap((row) => fields.flatMap((f) => (typeof row[f] === "string" && row[f].trim() !== "" ? [{ field: `${key}.${f}`, value: row[f] }] : [])));
}

export async function checkErasure(input: CheckInput): Promise<ErasureCheck> {
  const { config, data, subjectId } = input;
  const open = input.tasks.filter((t) => t.status !== "done" && t.status !== "cancelled");
  // A failed task's table is searched: what it didn't erase is still there.
  const later = new Set(open.filter((t) => t.status !== "failed" && t.table !== undefined).map((t) => `${t.kind === "delete-files" ? "files." : ""}${t.table}`));
  const left: LeftBehind[] = [];
  const unchecked = new Set<string>();

  // Rows that still point at the person.
  for (const [key, def] of Object.entries(config.data)) {
    if (later.has(key)) continue;
    const fields = Object.keys(def.fields);
    let rows: Record<string, unknown>[];
    try {
      rows = await data.read(def.table, def.subject, subjectId, fields);
    } catch {
      unchecked.add(key); // the database's message can quote the data, so it isn't kept
      continue;
    }
    for (const field of fields) {
      const present = rows.filter((row) => row[field] !== null && row[field] !== undefined && row[field] !== "");
      if (present.length === 0) continue;
      let erased: string;
      try {
        erased = String(erasedValue(def.fields[field]!.erase, { subjectId, table: key, field }));
      } catch {
        unchecked.add(`${key}.${field}`);
        continue;
      }
      const count = present.filter((row) => String(row[field]) !== erased).length;
      if (count > 0) left.push({ field: `${key}.${field}`, count, linked: true });
    }
  }

  // Rows that lost the link, found by what they hold. A row with another person's id is theirs.
  for (const [key, def] of Object.entries(config.data)) {
    if (later.has(key)) continue;
    for (const [field, to] of Object.entries(def.fields)) {
      if (field === def.subject) continue;
      const path = `${key}.${field}`;
      const values = new Set(input.known.filter((k) => comparable(k.field, fieldDef(config, k.field)!, path, to)).map((k) => k.value));
      let count = 0;
      try {
        for (const value of values) {
          const rows = await data.read(def.table, field, value, [def.subject]);
          count += rows.filter((row) => row[def.subject] === null || row[def.subject] === undefined).length;
        }
      } catch {
        unchecked.add(path);
      }
      if (count > 0) left.push({ field: path, count, linked: false });
    }
  }

  for (const [key, def] of Object.entries(config.files ?? {})) {
    const path = `files.${key}`;
    if (later.has(path)) continue;
    try {
      if (!input.files) throw new Error("no file access");
      const count = (await input.files.list(def.bucket, personFolder(def, key, subjectId))).length;
      if (count > 0) left.push({ field: path, count, linked: true });
    } catch {
      unchecked.add(path);
    }
  }

  return {
    subjectId,
    checkedAt: input.now,
    ok: left.length === 0 && unchecked.size === 0 && !open.some((t) => t.status === "failed"),
    left,
    waiting: open.map((t) => ({
      kind: t.kind,
      status: t.status,
      dueAt: t.dueAt,
      ...(t.table !== undefined ? { table: t.table } : {}),
      ...(t.processor !== undefined ? { processor: t.processor } : {}),
    })),
    unchecked: [...unchecked],
  };
}

/** The line saved with the account's erasure task, as proof of the check. */
export function checkNote(check: ErasureCheck): string {
  const parts = [
    check.left.length === 0
      ? "nothing left"
      : `left in ${check.left.map((l) => `${l.field} (${l.count}${l.linked ? "" : ", no longer linked"})`).join(", ")}`,
    ...(check.unchecked.length > 0 ? [`couldn't search ${check.unchecked.join(", ")}`] : []),
    ...(check.waiting.length > 0 ? [`${check.waiting.length} task(s) still to come`] : []),
  ];
  return `Checked ${check.checkedAt}: ${parts.join("; ")}`;
}
