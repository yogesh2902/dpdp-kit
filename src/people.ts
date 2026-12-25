// Which tables hold people themselves, and which columns link a row to a person: from table names
// (`users`, `customers`) and, where the schema has them, foreign keys (`profiles.id` references
// `auth.users`). Used by `dpdp-kit init` to find whose rows they are, and by the drift check.
import { tokenize } from "./personal.js";
import type { Schema, SchemaColumn, SchemaReference, SchemaTable } from "./schema-check.js";

/** Words for people. A table named for one holds people themselves: its own id is the subject. */
export const PEOPLE_WORDS = new Set(["user", "customer", "member", "person", "people", "client", "subscriber", "patient", "student", "employee"]);

/** `user_id`, `customerId`, `owner_user_id`, `student_id`: a column that says whose row it is. (`client_id` is too often an OAuth client.) */
export const SUBJECT_WORDS = new Set([...[...PEOPLE_WORDS].filter((w) => w !== "client"), "owner"]);

/** Columns that are a row's own id when the schema doesn't say which is the primary key. */
export const ID_COLUMNS = new Set(["id", "_id"]);

const singular = (word: string) => (word.endsWith("s") && !word.endsWith("ss") ? word.slice(0, -1) : word);
export const tableNames = (t: { name: string; key?: string }) => (t.key ? [t.name, t.key] : [t.name]);
/** `billing.invoices` → `invoices`. */
const bare = (name: string) => name.slice(name.lastIndexOf(".") + 1);

/** Whether a name is for people: `users`, `org_users`, `auth.users`, `Customer`. */
export function namedForPeople(name: string): boolean {
  const tokens = tokenize(bare(name));
  return tokens.length > 0 && PEOPLE_WORDS.has(singular(tokens[tokens.length - 1]!));
}

/**
 * When to delete a table's rows, next to the person's rows in other tables: higher goes later.
 * Deleting the account first can clear the column that says whose the other rows are
 * (`ON DELETE SET NULL`), and then they can't be found. So the rows a person's id belongs to
 * (`users.id`, `players.player_id`) go last, since a row's own id can't be cleared, and other
 * tables named for people (`customers.user_id`) just before them.
 */
export function deletionRank(def: { table: string; subject: string }): 0 | 1 | 2 {
  const subject = tokenize(def.subject);
  const table = tokenize(bare(def.table));
  if (table.length > 0) table[table.length - 1] = singular(table[table.length - 1]!);
  if (ID_COLUMNS.has(def.subject) || subject.join(" ") === [...table, "id"].join(" ")) return 2;
  return namedForPeople(def.table) ? 1 : 0;
}

export const isPeopleTable = (table: SchemaTable) => tableNames(table).some(namedForPeople);

/** A table's primary key columns, when the schema says which they are. */
export const primaryKey = (table: SchemaTable) => table.columns.filter((c) => c.primaryKey).map((c) => c.name);

/**
 * Whether a foreign key points at a row as a whole: at the referenced table's primary key, or at
 * columns the schema doesn't name (which in SQL means the primary key). A table outside the schema
 * (`auth.users`) has an unknown key, so only `id` counts.
 */
export function toPrimaryKey(ref: SchemaReference, target: SchemaTable | undefined): boolean {
  const to = ref.targetColumns;
  if (!to || to.length === 0) return true;
  const pk = target ? primaryKey(target) : [];
  if (pk.length > 0) return pk.length === to.length && pk.every((c) => to.includes(c));
  return to.length === 1 && ID_COLUMNS.has(to[0]!);
}

/** The schema's tables by every name the data map may use, and a way to resolve a reference to one. */
export function tableIndex(schema: Schema) {
  const byName = new Map<string, SchemaTable>();
  for (const t of schema.tables) for (const n of tableNames(t)) if (!byName.has(n)) byName.set(n, t);
  if (schema.schemas) for (const t of schema.tables) if (!t.name.includes(".") && !byName.has(`public.${t.name}`)) byName.set(`public.${t.name}`, t);
  /** A referenced table's database name: the table's own, or the name as written if the schema doesn't have it. */
  const resolve = (name: string) => byName.get(name)?.name ?? name;
  return { byName, resolve };
}

/**
 * The tables that hold one row per person, by database name:
 * - tables named for people (`users`, `customers`);
 * - people tables outside the schema that it references (Supabase's `auth.users`);
 * - tables whose primary key is a foreign key to one of those, one to one: `profiles.id` →
 *   `auth.users`, then `private_profiles.id` → `profiles.id`.
 */
export function peopleTables(schema: Schema): Set<string> {
  const { byName, resolve } = tableIndex(schema);
  const people = new Set<string>();
  for (const t of schema.tables) if (isPeopleTable(t)) people.add(t.name);
  for (const t of schema.tables) for (const ref of t.references ?? []) if (!byName.has(ref.table) && namedForPeople(ref.table)) people.add(ref.table);
  for (let changed = true; changed; ) {
    changed = false;
    for (const t of schema.tables) {
      if (people.has(t.name)) continue;
      const pk = primaryKey(t);
      if (pk.length !== 1) continue;
      const extends_ = (t.references ?? []).some(
        (ref) => ref.columns.length === 1 && ref.columns[0] === pk[0] && people.has(resolve(ref.table)) && toPrimaryKey(ref, byName.get(ref.table)),
      );
      if (extends_) {
        people.add(t.name);
        changed = true;
      }
    }
  }
  return people;
}

/**
 * The columns of a table that point at a person: a one-column foreign key to a people table's
 * primary key (not the table itself), in column order.
 */
export function personLinks(table: SchemaTable, people: ReadonlySet<string>, schema: Schema): string[] {
  const { byName, resolve } = tableIndex(schema);
  const links = new Set<string>();
  for (const ref of table.references ?? []) {
    const target = resolve(ref.table);
    if (ref.columns.length !== 1 || target === table.name || !people.has(target) || !toPrimaryKey(ref, byName.get(ref.table))) continue;
    links.add(ref.columns[0]!);
  }
  return table.columns.map((c) => c.name).filter((n) => links.has(n));
}

/** The singular people word a table is named for: `users` and `org_users` → `user`. */
function peopleWord(table: SchemaTable): string | undefined {
  for (const n of tableNames(table)) {
    const tokens = tokenize(n);
    const last = tokens.length > 0 ? singular(tokens[tokens.length - 1]!) : undefined;
    if (last && PEOPLE_WORDS.has(last)) return last;
  }
  return undefined;
}

/** `user_id`, `person`, `owner_user_id`: a column named for whose row it is. */
const personNamed = (column: SchemaColumn) => tableNames(column).some((n) => tokenize(n).some((t) => SUBJECT_WORDS.has(singular(t))));

/**
 * Columns whose name says they hold a person's id, foreign key or not: `orders.user_id`,
 * `customerId`, `white_user_id`. The shortest names come first; `word` is the person word.
 */
export function namedLinks(table: SchemaTable): { column: SchemaColumn; word: string }[] {
  return table.columns
    .map((column) => ({ column, tokens: tableNames(column).map(tokenize).find((t) => t.length >= 2 && t[t.length - 1] === "id" && SUBJECT_WORDS.has(t[t.length - 2]!)) }))
    .filter((x) => x.tokens !== undefined)
    .sort((a, b) => a.tokens!.length - b.tokens!.length)
    .map(({ column, tokens }) => ({ column, word: tokens![tokens!.length - 2]! }));
}

/**
 * What a link's name says besides "a person's id": `white_user_id` → `white`, `faculty_id` →
 * `faculty`, `score_overridden_by` → `score overridden by`. Empty for `user_id` and `owner_id`:
 * those are whose row it is.
 */
export function linkRole(column: SchemaColumn): string[] {
  const tokens = tokenize(column.name);
  while (tokens.length > 0 && ROLELESS.has(singular(tokens[tokens.length - 1]!))) tokens.pop();
  return tokens;
}
const ROLELESS = new Set([...SUBJECT_WORDS, "id", "uid", "uuid", "account", "profile"]);

/**
 * Which of a row's people a column is about, when the row points at several: the link whose role
 * starts the column's name (`white_name` goes with `white_user_id`), else the link with no role
 * (`user_id`), else undefined: the names don't say.
 */
export function aboutWhom(column: SchemaColumn, links: readonly SchemaColumn[]): { link: SchemaColumn; byRole: boolean } | undefined {
  const tokens = tokenize(column.name);
  const roles = links.map((link) => ({ link, role: linkRole(link) }));
  const [match] = roles
    .filter(({ role }) => role.length > 0 && role.length < tokens.length && role.every((t, i) => tokens[i] === t))
    .sort((a, b) => b.role.length - a.role.length);
  if (match) return { link: match.link, byRole: true };
  const owner = roles.find(({ role }) => role.length === 0);
  return owner ? { link: owner.link, byRole: false } : undefined;
}

/** Whose rows a table holds, as `subjectOf()` finds it. */
export interface Subject {
  column?: SchemaColumn;
  /** Other columns that point at a person too. */
  others?: SchemaColumn[];
  todo?: string;
}

/**
 * The column that says whose row it is:
 * - a foreign key to a people table: `users`, a people table the schema doesn't define (Supabase's
 *   `auth.users`), or a table whose primary key references one of those (`profiles.id` →
 *   `auth.users`). With several, one named for a person (`user_id`, `person`) wins, then the
 *   primary key, and the plan says to check it;
 * - else a column named for a person, `user_id` or `customerId`;
 * - else, for a people table, its own id. A people table that links to another (`customers.user_id`
 *   when there's a `users` table) takes the link: erasure looks the person up by it.
 */
export function subjectOf(table: SchemaTable, people: ReadonlySet<string>, schema: Schema): Subject {
  const isPeople = people.has(table.name);
  const column = (name: string) => table.columns.find((c) => c.name === name)!;
  const links = personLinks(table, people, schema).map(column);
  const rank = (c: SchemaColumn) => (personNamed(c) ? 2 : 0) + (c.primaryKey ? 1 : 0);
  const byRank = [...links].sort((a, b) => rank(b) - rank(a));
  const named = namedLinks(table).filter((x) => !links.includes(x.column));
  if (byRank[0]) {
    const others = byRank.slice(1).map((c) => c.name);
    if (others.length === 0) return { column: byRank[0] };
    const all = [byRank[0].name, ...others].join(", ");
    return {
      column: byRank[0],
      others: byRank.slice(1),
      todo:
        `${table.name} has ${byRank.length} columns pointing at a person (${all}). Check subject is the one whose data these rows are: ` +
        `a person's rows are found by subject alone, so rows that point at them only through ${others.join(" or ")} aren't in their access or erasure requests. ` +
        `Deleting the account deletes these rows for everyone; to keep them, see https://dpdp-kit.js.org/docs/erasure/#rows-two-people-share`,
    };
  }
  if (isPeople) {
    // A people table named for a link to another people table here: customers.user_id, with a users table.
    const otherWords = new Set(
      schema.tables
        .filter((p) => p !== table && isPeopleTable(p) && tableNames(p).some((n) => tokenize(n).length === 1))
        .map(peopleWord),
    );
    const toOther = named.find((l) => otherWords.has(l.word))?.column;
    if (toOther) return { column: toOther };
    const own = table.columns.find((c) => c.primaryKey && table.columns.filter((x) => x.primaryKey).length === 1) ?? table.columns.find((c) => tableNames(c).some((n) => ID_COLUMNS.has(n)));
    if (own) return { column: own };
  }
  return named[0] ? { column: named[0].column } : {};
}
