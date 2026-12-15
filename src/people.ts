// Which tables hold people themselves, and which columns link a row to a person: from table names
// (`users`, `customers`) and, where the schema has them, foreign keys (`profiles.id` references
// `auth.users`). Used by `dpdp-kit init` to find whose rows they are, and by the drift check.
import { tokenize } from "./personal.js";
import type { Schema, SchemaReference, SchemaTable } from "./schema-check.js";

/** Words for people. A table named for one holds people themselves: its own id is the subject. */
export const PEOPLE_WORDS = new Set(["user", "customer", "member", "person", "people", "client", "subscriber", "patient", "student", "employee"]);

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
