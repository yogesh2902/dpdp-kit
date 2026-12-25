import type { Issue } from "./audit.js";
import { type DpdpConfig, type EraseWith, REDACTED, type TableDef } from "./config.js";
import { durationMs, isDuration } from "./duration.js";
import { planErasure } from "./erasure.js";
import { deletionRank, peopleTables, subjectOf } from "./people.js";
import { guessPersonal, type PersonalGuess, tokenize } from "./personal.js";
import { tasksFromPlan } from "./retention.js";

/** A column as your ORM sees it: its database name, and the property name in code if different. */
export interface SchemaColumn {
  name: string;
  key?: string;
  /** The column rejects NULL. Used to check each field's `erase` setting. */
  notNull?: boolean;
  /** Kind of value the column holds, when known. Used to check each field's `erase` setting. */
  type?: "string" | "number" | "boolean" | "other";
  /**
   * The column's SQL type (`integer`, `uuid`, `varchar(255)`…), when known. SQL data access casts
   * parameters to it. From `mongooseSchema()`, `array` marks an array, so erasure reaches every element.
   */
  sqlType?: string;
  /** The column is (part of) the table's primary key. Used to find tables that extend a people table, one row per person. */
  primaryKey?: boolean;
}

/** A foreign key: these columns point at rows of another table. */
export interface SchemaReference {
  /** The referencing columns, as named in the database. */
  columns: readonly string[];
  /** The referenced table's database name. */
  table: string;
  /** The referenced columns, when known. None means the referenced table's primary key. */
  targetColumns?: readonly string[];
  /** What the database does to these rows when the referenced row is deleted. Default "no action". */
  onDelete?: "cascade" | "set null" | "set default" | "restrict" | "no action";
}

export interface SchemaTable {
  /** The table's name in the database. */
  name: string;
  /** The name in code, if different: a Prisma model name (`User` for `@@map("users")`). The data map may use either. */
  key?: string;
  /** A view (Prisma's `view`): it shows other tables' rows, so there's nothing in it to erase. */
  view?: boolean;
  columns: readonly SchemaColumn[];
  /** Foreign keys from this table. Used to check that legal holds survive account deletion. */
  references?: readonly SchemaReference[];
}

/** Your database schema in a neutral shape. `drizzleSchema()`, `prismaSchema()`, `mongooseSchema()` and `sqlSchema()` build one. */
export interface Schema {
  tables: readonly SchemaTable[];
  /**
   * The database schemas (namespaces) the source defines, from `sqlSchema()`: `public`, and any
   * other it creates. A data map table in another schema, such as Supabase's `auth.users`, is managed
   * outside your SQL, so the drift check doesn't look for it. `public.profiles` names `profiles`.
   */
  schemas?: readonly string[];
  /** From `sqlSchema()`: the SQL uses Supabase Storage, so people may have files in it. */
  supabaseStorage?: SupabaseStorageUse;
}

export interface SupabaseStorageUse {
  /** Functions that delete rows of `storage.objects` or `storage.buckets` with SQL, which Supabase refuses. */
  sqlDeletes: readonly {
    function: string;
    /** Every table the function deletes from, `storage.objects` included. */
    tables: readonly string[];
  }[];
}

/**
 * Whether a data map table lives in a database schema the schema source doesn't define, so it
 * can't be checked: Supabase's `auth.users` against a project's SQL. Only SQL schemas say which
 * database schemas they define; with any other source, every table is expected.
 */
export function outsideSchema(schema: Schema, table: string): boolean {
  const dot = table.indexOf(".");
  return schema.schemas !== undefined && dot > 0 && !schema.schemas.includes(table.slice(0, dot));
}

/** dpdp-kit's own tables (`dpdp_consent_events`…) are never checked. */
export const OWN_TABLE_PREFIX = "dpdp_";

const matches = (column: SchemaColumn, name: string) => column.name === name || column.key === name;

/**
 * The table and column a `notPersonal` entry names, or undefined if it names nothing. Column names
 * can hold dots (nested Mongoose paths: `users.address.city`), so each dot is tried as the split,
 * left to right, until one names a real table and column.
 */
function resolveNotPersonal(entry: string, byName: Map<string, SchemaTable>): { table: SchemaTable; column?: SchemaColumn } | undefined {
  for (let dot = entry.indexOf("."); dot > 0; dot = entry.indexOf(".", dot + 1)) {
    const table = byName.get(entry.slice(0, dot));
    const columnName = entry.slice(dot + 1);
    if (!table) continue;
    if (columnName === "*") return { table };
    const column = table.columns.find((c) => matches(c, columnName));
    if (column) return { table, column };
  }
  return undefined;
}

export function strongest(a: PersonalGuess | undefined, b: PersonalGuess | undefined) {
  if (!a) return b;
  if (!b) return a;
  return b.confidence === "strong" && a.confidence === "weak" ? b : a;
}

/**
 * Why erasing this column with this setting would fail, judged from the schema, or undefined if it
 * wouldn't (or can't be told: a function value is only known when it runs). `checkSchema()` reports
 * these as errors, and `dpdp-kit init` picks an erase setting that has none, so the two agree.
 * - `erase-not-null`: erasing writes NULL to a NOT NULL column.
 * - `erase-type-mismatch`: erasing writes a value of another kind (text to a number column).
 */
export function eraseConflict(
  erase: EraseWith | undefined,
  column: SchemaColumn,
): { code: "erase-not-null" } | { code: "erase-type-mismatch"; value: string | number | boolean; kind: "string" | "number" | "boolean"; columnType: string } | undefined {
  const fixed = erase === undefined || erase === "null" ? null : erase === "redact" ? REDACTED : typeof erase.value === "function" ? undefined : erase.value;
  if (fixed === undefined) return undefined; // a function: checked when it runs
  if (fixed === null) return column.notNull ? { code: "erase-not-null" } : undefined;
  const kind = typeof fixed as "string" | "number" | "boolean";
  if (column.type && column.type !== "other" && column.type !== kind) return { code: "erase-type-mismatch", value: fixed, kind, columnType: column.type };
  return undefined;
}

/**
 * Whether this field only ever goes together with its row: the table has `erase: "rows"`, and no
 * other field has a purpose this one doesn't, which could keep the row after this field's purposes
 * end. Its own erase setting is then never used. A legal hold has its own ending, so it doesn't count.
 */
function goesWithRow(def: TableDef, field: string): boolean {
  if (def.erase !== "rows" || def.legalHold) return false;
  const own = new Set(def.fields[field]?.purposes);
  return Object.values(def.fields).every((f) => f.purposes.every((p) => own.has(p)));
}

/**
 * An erase setting that the column can't take fails only when the task runs, which is often a year
 * after the withdrawal (Rule 8(3)). Catch it now, from the schema.
 */
function checkEraseAgainstColumn(erase: EraseWith | undefined, column: SchemaColumn, path: string, where: string, rows: boolean, issues: Issue[]) {
  const conflict = eraseConflict(erase, column);
  if (conflict?.code === "erase-not-null") {
    issues.push({
      level: "error",
      code: "erase-not-null",
      path,
      message:
        `${where} is NOT NULL, so erasing it to NULL will fail. Set erase: "redact" for text, or erase: { value: … } with something the column accepts. ` +
        (rows
          ? 'The table has erase: "rows", but another field in it has a purpose this one doesn\'t, so this field can be erased while the row stays.'
          : 'If the whole row should go when its purposes end, set erase: "rows" on the table instead.'),
    });
  } else if (conflict?.code === "erase-type-mismatch") {
    issues.push({
      level: "error",
      code: "erase-type-mismatch",
      path,
      message: `${where} holds ${conflict.columnType} values, but erase writes a ${conflict.kind} (${JSON.stringify(conflict.value)}). Use erase: { value: … } with a ${conflict.columnType}.`,
    });
  }
}

/**
 * `identifier` in the table where better-auth (`verification`) and Auth.js (`VerificationToken`)
 * keep login codes: the email address or phone number a code was sent to, with nothing else that
 * says whose it is.
 */
export function isLoginIdentifier(table: SchemaTable, column: SchemaColumn): boolean {
  if (tokenize(column.name).join(" ") !== "identifier") return false;
  const named = [table.name, table.key ?? ""].some((n) => /(^| )verifications?( tokens?)?$/.test(tokenize(n.slice(n.lastIndexOf(".") + 1)).join(" ")));
  return named && table.columns.some((c) => /^(expires?|expiry|expiration)$/.test(tokenize(c.name)[0] ?? ""));
}

/**
 * Whether a column looks personal, by its name, unless the schema says otherwise:
 * - a foreign key to another table's row isn't what its name says: `reports.photo_id` is a
 *   photo's id, not a photo. A link to a people table (`users`, `auth.users`, or a table whose
 *   primary key references one) is still judged by its name;
 * - a boolean column isn't contact or identity data: `whatsapp_consent` says whether, not what.
 *   It can still be other kinds, such as health (`has_diabetes`).
 *
 * Only schemas that give types and foreign keys (SQL, Drizzle, Prisma) get these exceptions.
 * `people` holds people tables' database names, as `peopleTables()` gives them.
 */
export function guessColumn(
  table: SchemaTable,
  column: SchemaColumn,
  people: ReadonlySet<string>,
  resolve: (name: string) => string = (name) => name,
): PersonalGuess | undefined {
  const guess = strongest(guessPersonal(column.name), column.key ? guessPersonal(column.key) : undefined);
  if (!guess) return isLoginIdentifier(table, column) ? { category: "contact", confidence: "weak", matched: "identifier", since: "0.10" } : undefined;
  if (column.type === "boolean" && (guess.category === "contact" || guess.category === "identity")) return undefined;
  if ((table.references ?? []).some((r) => r.columns.includes(column.name) && !people.has(resolve(r.table)))) return undefined;
  return guess;
}

/**
 * Compare the data map with the real schema, both ways:
 * - columns that look personal but aren't in the data map (strong guesses are errors, weak ones
 *   warnings), so a new `phone` column can't ship without a purpose;
 * - tables whose rows belong to a person but aren't in the data map (warnings);
 * - data map entries whose table or column no longer exists, so the map can't go stale.
 */
export function checkSchema(config: DpdpConfig<string>, schema: Schema): Issue[] {
  const issues: Issue[] = [];
  const byName = new Map<string, SchemaTable>();
  for (const table of schema.tables) if (!byName.has(table.name)) byName.set(table.name, table);
  for (const table of schema.tables) if (table.key && !byName.has(table.key)) byName.set(table.key, table);
  if (schema.schemas) for (const table of schema.tables) if (!table.name.includes(".") && !byName.has(`public.${table.name}`)) byName.set(`public.${table.name}`, table);
  const outside = (name: string) => outsideSchema(schema, name);

  // 1. The data map must point at real tables and columns.
  const mapped = new Map<string, SchemaColumn[]>();
  for (const [key, def] of Object.entries(config.data ?? {})) {
    const table = byName.get(def.table);
    if (!table && outside(def.table)) continue; // e.g. auth.users: not in your SQL, so nothing to compare
    if (!table) {
      issues.push({
        level: "error",
        code: "unknown-table",
        path: `data.${key}.table`,
        message: `Table "${def.table}" isn't in the schema. Fix the name, or remove it from the data map if the table is gone.`,
      });
      continue;
    }
    const list = mapped.get(table.name) ?? [];
    const subject = table.columns.find((c) => matches(c, def.subject));
    if (subject) list.push(subject);
    else {
      issues.push({
        level: "error",
        code: "unknown-column",
        path: `data.${key}.subject`,
        message: `Column "${def.subject}" isn't in table "${table.name}". The subject column must exist to find a person's rows.`,
      });
    }
    for (const [field, fieldDef] of Object.entries(def.fields ?? {})) {
      const column = table.columns.find((c) => matches(c, field));
      if (column) {
        list.push(column);
        if (!goesWithRow(def, field)) {
          checkEraseAgainstColumn(fieldDef.erase, column, `data.${key}.fields.${field}.erase`, `${table.name}.${column.name}`, def.erase === "rows" && !def.legalHold, issues);
        }
      } else {
        issues.push({
          level: "error",
          code: "unknown-column",
          path: `data.${key}.fields.${field}`,
          message: `Column "${field}" isn't in table "${table.name}". Fix the name, or remove it if the column was dropped.`,
        });
      }
    }
    mapped.set(table.name, list);
  }

  // 2. notPersonal entries must still point at something.
  const ignoredTables = new Set<SchemaTable>();
  const ignoredColumns = new Set<SchemaColumn>();
  for (const entry of config.notPersonal ?? []) {
    const found = resolveNotPersonal(entry, byName);
    if (found?.column) ignoredColumns.add(found.column);
    else if (found) ignoredTables.add(found.table);
    else {
      issues.push({
        level: "warning",
        code: "stale-not-personal",
        path: "notPersonal",
        message: `"${entry}" doesn't match any table or column. Use "table.column" or "table.*", or remove it.`,
      });
    }
  }

  // 3. Every column that looks personal must be in the data map or in notPersonal.
  const people = peopleTables(schema);
  const resolve = (name: string) => byName.get(name)?.name ?? name;
  for (const table of new Set(byName.values())) {
    if (table.name.startsWith(OWN_TABLE_PREFIX) || ignoredTables.has(table)) continue;
    const known = mapped.get(table.name) ?? [];
    let flagged = false;
    for (const column of table.columns) {
      if (known.includes(column) || ignoredColumns.has(column)) continue;
      const guess = guessColumn(table, column, people, resolve);
      if (!guess) continue;
      flagged = true;
      issues.push({
        level: guess.confidence === "strong" ? "error" : "warning",
        code: "unmapped-personal-column",
        path: `schema.${table.name}.${column.name}`,
        message:
          `Looks like personal data (${guess.category}, matched "${guess.matched}") but isn't in the data map. ` +
          `Add it under \`data\` with the purposes it's held for, or add "${table.name}.${column.name}" to \`notPersonal\`.`,
        ...(guess.since && guess.confidence === "weak" ? { since: guess.since } : {}),
      });
    }
    // A table nobody mapped whose rows belong to a person: wallets, by user_id. Its columns (a
    // balance) don't look personal, so nothing above said so.
    if (flagged || table.view || mapped.has(table.name)) continue;
    const { column: subject, others = [] } = subjectOf(table, people, schema);
    if (!subject) continue;
    issues.push({
      level: "warning",
      code: "unmapped-linked-table",
      path: `schema.${table.name}`,
      message:
        `Its rows belong to a person (${[subject, ...others].map((c) => c.name).join(", ")}), but the table isn't in the data map, so they're missing from access and erasure requests. ` +
        `Add it under \`data\`, or add "${table.name}.*" to \`notPersonal\` if the rows say nothing about the person.`,
      since: "0.10",
    });
  }

  // 4. Deleting an account mustn't delete held rows, or lose track of rows still to be erased.
  issues.push(...checkAccountReferences(config, byName, outside));

  // 5. Rows of an unmapped table can make erasing a mapped one fail.
  issues.push(...checkIndirectRows(config, schema, byName, people, new Set([...mapped.keys(), ...[...ignoredTables].map((t) => t.name)])));

  return issues;
}

/**
 * Tables that belong to a person only through another table: `order_items` through `orders`. They
 * have no column with the person's id, so the data map can't hold them. When `orders` rows are
 * erased by deleting them, a foreign key without ON DELETE CASCADE or SET NULL makes that fail while
 * a row points at them. With CASCADE they go too, so there's nothing to say.
 */
function checkIndirectRows(config: DpdpConfig<string>, schema: Schema, byName: Map<string, SchemaTable>, people: ReadonlySet<string>, known: ReadonlySet<string>): Issue[] {
  const resolve = (name: string) => byName.get(name)?.name ?? name;
  /** Tables whose rows go when a person's data is erased, each with the mapped table it goes with. */
  const goes = new Map<string, string>();
  for (const def of Object.values(config.data ?? {})) {
    const name = byName.get(def.table)?.name;
    if (name && !people.has(name) && (!def.legalHold || def.legalHold.then === "delete")) goes.set(name, name);
  }
  const others = schema.tables.filter((t) => !t.view && !t.name.startsWith(OWN_TABLE_PREFIX) && !known.has(t.name) && !people.has(t.name) && !subjectOf(t, people, schema).column);
  for (let changed = true; changed; ) {
    changed = false;
    for (const t of others) {
      const parent = goes.has(t.name) ? undefined : (t.references ?? []).find((r) => r.onDelete === "cascade" && goes.has(resolve(r.table)));
      if (!parent) continue;
      goes.set(t.name, goes.get(resolve(parent.table))!);
      changed = true;
    }
  }
  const issues: Issue[] = [];
  for (const t of others) {
    if (goes.has(t.name)) continue;
    const ref = (t.references ?? []).find((r) => goes.has(resolve(r.table)) && (r.onDelete === undefined || r.onDelete === "no action" || r.onDelete === "restrict"));
    if (!ref) continue;
    const target = resolve(ref.table);
    const root = goes.get(target)!;
    const columns = ref.columns.join(", ");
    issues.push({
      level: "warning",
      code: "indirect-rows-block-erase",
      path: `schema.${t.name}.${ref.columns.join(",")}`,
      message:
        `${t.name}.${columns} references ${target} (ON DELETE ${(ref.onDelete ?? "no action").toUpperCase()}), so erasing a person's ${root} rows fails while ${t.name} rows point at ${target === root ? "them" : `the ${target} rows that go with them`}. ` +
        `Use ON DELETE CASCADE if they should go too, or SET NULL if they say nothing about the person. If your code deletes them first, add "${t.name}.*" to \`notPersonal\`.`,
      since: "0.10",
    });
  }
  return issues;
}

/** When each data map table is erased or deleted after an account deletion, as `tasksFromPlan` dates it. Undefined if the config isn't valid yet. */
function deletionTimes(config: DpdpConfig<string>): Map<string, number> | undefined {
  try {
    const plan = planErasure(config, { subjectId: "audit", reason: "account-deletion", ended: Object.keys(config.purposes), remaining: [] });
    const tasks = tasksFromPlan(config, plan, new Date(0).toISOString());
    return new Map(tasks.flatMap((t) => (t.table !== undefined && t.kind !== "delete-files" ? [[t.table, Date.parse(t.dueAt)] as const] : [])));
  } catch {
    return undefined;
  }
}

/**
 * Account deletion deletes the person's rows in every table without a legal hold, and keeps the
 * held ones (invoices kept for GST). A foreign key from a held table to a deleted one breaks that:
 * ON DELETE CASCADE deletes the held rows with the account, SET NULL on the subject column loses
 * whose rows they are (so they can't be anonymised when the hold ends), and RESTRICT or NO ACTION
 * make the deletion fail for as long as the held rows exist.
 *
 * SET NULL matters without a hold too. Rows due at the same time as the account are erased before
 * it, but rows due later have already lost their link by then.
 */
function checkAccountReferences(config: DpdpConfig<string>, byName: Map<string, SchemaTable>, outside: (name: string) => boolean): Issue[] {
  const issues: Issue[] = [];
  const entries = Object.entries(config.data ?? {});
  // A table outside your SQL (auth.users) is still deleted with the account when the data map has it.
  const deletedName = (table: string) => byName.get(table)?.name ?? (outside(table) ? table : undefined);
  const deleted = new Set(entries.filter(([, def]) => !def.legalHold).flatMap(([, def]) => (deletedName(def.table) ? [deletedName(def.table)!] : [])));
  const times = deletionTimes(config);
  /** Why these rows lose their link before they're erased, or undefined if they're erased first. */
  const lostTo = (key: string, def: TableDef, target: string): "later" | "order" | undefined => {
    const targets = entries.filter(([, d]) => !d.legalHold && deletedName(d.table) === target);
    if (!times) return def.legalHold ? "later" : undefined;
    const at = times.get(key);
    if (at === undefined) return undefined;
    if (targets.some(([k]) => (times.get(k) ?? Infinity) < at)) return "later";
    return targets.some(([, d]) => deletionRank(d) <= deletionRank(def)) ? "order" : undefined;
  };
  for (const [key, def] of entries) {
    const hold = def.legalHold;
    const held = byName.get(def.table);
    if (!held) continue;
    if (!hold) {
      const own = held.columns.find((c) => matches(c, def.subject))?.name;
      for (const ref of held.references ?? []) {
        const target = byName.get(ref.table)?.name ?? ref.table;
        if (!own || !ref.columns.includes(own) || !deleted.has(target) || target === held.name) continue;
        if (ref.onDelete !== "set null" && ref.onDelete !== "set default") continue;
        const lost = lostTo(key, def, target);
        if (!lost) continue;
        issues.push({
          level: "warning",
          code: "erasure-link-lost",
          path: `schema.${held.name}.${ref.columns.join(",")}`,
          message:
            `${held.name}.${ref.columns.join(", ")} references ${target} with ON DELETE ${ref.onDelete.toUpperCase()}, so deleting an account clears whose ${held.name} rows they are. ` +
            (lost === "later"
              ? `They're due to be erased later than ${target} (see afterWithdrawal), and can't be found by then. `
              : `dpdp-kit can't tell from the data map that ${target} must go last, so the ${held.name} rows may not be found. `) +
            `Use ON DELETE CASCADE if the rows should go with the account. Otherwise drop the foreign key and keep ${ref.columns.join(", ")} as a plain, indexed column.`,
          since: "0.9",
        });
      }
      continue;
    }
    const subject = held.columns.find((c) => matches(c, def.subject))?.name;
    for (const ref of held.references ?? []) {
      const target = byName.get(ref.table)?.name ?? ref.table;
      if (!deleted.has(target) || target === held.name) continue;
      const where = `${held.name}.${ref.columns.join(", ")}`;
      const path = `schema.${held.name}.${ref.columns.join(",")}`;
      const keep = `the legal hold (${hold.reason}, ${hold.keep})`;
      const plain = `Drop the foreign key and keep ${ref.columns.join(", ")} as a plain, indexed column, so the ${held.name} rows outlive the account.`;
      const onDelete = ref.onDelete ?? "no action";
      if (onDelete === "cascade") {
        // interview_sessions goes with user_id, as its own entry says. This entry only covers what's
        // about reviewed_by, and keeps nothing for longer.
        const goesWith = isDuration(hold.keep) && durationMs(hold.keep) === 0 && entries.some(([, d]) => !d.legalHold && byName.get(d.table) === held && ref.columns.length === 1 && matches(held.columns.find((c) => c.name === ref.columns[0])!, d.subject));
        if (goesWith) continue;
        issues.push({
          level: "error",
          code: "held-rows-cascade",
          path,
          message: `${where} references ${target} with ON DELETE CASCADE, so deleting an account also deletes the ${held.name} rows that ${keep} says to keep. ${plain}`,
        });
      } else if (onDelete === "set null" || onDelete === "set default") {
        if (subject && ref.columns.includes(subject) && lostTo(key, def, target)) {
          issues.push({
            level: "error",
            code: "held-link-lost",
            path,
            message: `${where} references ${target} with ON DELETE ${onDelete.toUpperCase()}, so deleting an account clears whose ${held.name} rows they are, and they can't be found to ${hold.then} when ${keep} ends. ${plain}`,
          });
        }
      } else {
        issues.push({
          level: "warning",
          code: "held-rows-block-delete",
          path,
          message: `${where} references ${target} (ON DELETE ${onDelete.toUpperCase()}), so deleting an account fails while ${keep} keeps the ${held.name} rows. The erasure task will fail and retry. ${plain}`,
        });
      }
    }
  }
  return issues;
}
