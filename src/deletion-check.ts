// `dpdp-kit check-deletion`: what the database itself does when a person's account row is deleted,
// from the schema's foreign keys. It needs no config, so it's a first look at a project.
import { aboutWhom, linkRole, namedLinks, peopleTables, personLinks, subjectOf, tableIndex, tableNames } from "./people.js";
import { type PersonalGuess, tokenize } from "./personal.js";
import { guessColumn, isLoginIdentifier, OWN_TABLE_PREFIX, type Schema, type SchemaColumn, type SchemaReference, type SchemaTable } from "./schema-check.js";

export type DeletionCode =
  /** A foreign key makes the database refuse the deletion. */
  | "deletion-blocked"
  /** Rows stay with the person's data in them, and nothing says whose they are any more. */
  | "data-left-behind"
  /** `ON DELETE CASCADE` deletes rows that may be another person's too. */
  | "others-rows-deleted"
  /** Rows point at a person by a column with no foreign key, so the database leaves them. */
  | "rows-not-linked"
  /** Personal data in a table with nothing that says whose it is. */
  | "no-link-to-person"
  /** A database function deletes stored files with SQL, which Supabase refuses. */
  | "storage-sql-delete"
  /** Files in Supabase Storage stay when the account goes. */
  | "files-left-behind";

export interface DeletionFinding {
  /** `error`: goes wrong unless your code prevents it. `warning`: depends on what the rows mean. */
  level: "error" | "warning";
  code: DeletionCode;
  /** The column or table it's about: `games.white_user_id`. */
  path: string;
  message: string;
}

export interface DeletionReport {
  /** The tables whose rows are the people: `users`, or Supabase's `auth.users`. Those that go with another, such as `profiles`, are in `deleted`. */
  people: string[];
  /** Tables whose rows the database deletes with the account. */
  deleted: string[];
  /** Tables whose rows stay, with the link to the person cleared. */
  kept: string[];
  findings: DeletionFinding[];
}

/** Last words of columns that say when, not what: a table of links and times holds nothing else. */
const TIME_WORDS = new Set(["at", "on", "date", "time", "timestamp"]);

const sql = (action: SchemaReference["onDelete"]) => `ON DELETE ${(action ?? "no action").toUpperCase()}`;
const list = (items: readonly string[]) => (items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`);

/**
 * What goes wrong when a person's account row is deleted, judged from the schema alone. The people
 * tables are found as `dpdp-kit init` finds them. Code that erases rows first can make a finding
 * moot: the check can't see it. Schemas without foreign keys (Mongoose) only get the findings
 * about rows nothing deletes.
 */
export function checkDeletion(source: Schema): DeletionReport {
  const schema: Schema = { ...source, tables: source.tables.filter((t) => !t.view) };
  const people = peopleTables(schema);
  const { byName, resolve } = tableIndex(schema);
  const tables = schema.tables.filter((t) => !t.name.startsWith(OWN_TABLE_PREFIX));
  const errors: DeletionFinding[] = [];
  const warnings: DeletionFinding[] = [];
  const add = (level: DeletionFinding["level"], code: DeletionCode, path: string, message: string) =>
    (level === "error" ? errors : warnings).push({ level, code, path, message });

  // What goes with the account: the people tables, and whatever cascades from them.
  const goes = new Set(people);
  for (let changed = true; changed; ) {
    changed = false;
    for (const t of tables) {
      if (goes.has(t.name) || !(t.references ?? []).some((r) => r.onDelete === "cascade" && goes.has(resolve(r.table)))) continue;
      goes.add(t.name);
      changed = true;
    }
  }

  const kept: string[] = [];
  for (const table of tables) {
    const refs = (table.references ?? []).filter((r) => goes.has(resolve(r.table)));
    const column = (name: string) => table.columns.find((c) => c.name === name)!;
    const links = personLinks(table, people, schema).map(column);
    const refOf = (link: SchemaColumn) => refs.find((r) => r.columns.length === 1 && r.columns[0] === link.name && people.has(resolve(r.table)))!;
    const personal = table.columns
      .filter((c) => !links.includes(c))
      .map((c) => ({ column: c, guess: guessColumn(table, c, people, resolve) }))
      .filter((x): x is { column: SchemaColumn; guess: PersonalGuess } => x.guess !== undefined);
    const cascades = refs.filter((r) => r.onDelete === "cascade" && resolve(r.table) !== table.name);

    for (const ref of refs) {
      const target = resolve(ref.table);
      const path = `${table.name}.${ref.columns.join(", ")}`;
      const clears = ref.onDelete === "set null";
      if (clears && ref.columns.some((c) => column(c)?.notNull)) {
        add("error", "deletion-blocked", path, `references ${target} with ON DELETE SET NULL, but the column is NOT NULL, so deleting a ${target} row fails`);
      } else if (ref.onDelete === undefined || ref.onDelete === "no action" || ref.onDelete === "restrict") {
        // Rows that also go by a cascade are gone by the time NO ACTION is checked; another person's aren't.
        const others = !people.has(target) && cascades.length > 0;
        add(
          others ? "warning" : "error",
          "deletion-blocked",
          path,
          others
            ? `references ${target} (${sql(ref.onDelete)}), whose rows go with the account, so the deletion can fail when another person's ${table.name} rows point at them`
            : target === table.name
              ? `references ${target} itself (${sql(ref.onDelete)}), so a row that others point at can't be deleted`
              : `references ${target} (${sql(ref.onDelete)}), so deleting a ${target} row fails while ${table.name} rows point at it`,
        );
      }
    }

    // Rows that stay, with whose they are cleared.
    const cleared = links.filter((l) => ["set null", "set default"].includes(refOf(l).onDelete ?? "") && !(l.notNull && refOf(l).onDelete === "set null"));
    if (cleared.length > 0 && cascades.length === 0) kept.push(table.name);
    for (const link of cleared) {
      const sure: string[] = [];
      const maybe: string[] = [];
      for (const { column: c, guess } of personal) {
        const about = aboutWhom(c, links);
        if (about ? about.link !== link : guess.confidence === "weak") continue; // someone else's, or products.name with created_by
        (about && (about.byRole || guess.confidence === "strong") ? sure : maybe).push(c.name);
      }
      if (sure.length + maybe.length === 0) continue;
      const stay = (columns: string[]) => `${list(columns)} ${columns.length === 1 ? "stays" : "stay"}`;
      const how = refOf(link).onDelete === "set null" ? "is set to NULL" : "is set to its default";
      const path = `${table.name}.${link.name}`;
      if (sure.length > 0) add("error", "data-left-behind", path, `${how} and ${stay(sure)}`);
      if (maybe.length > 0) add("warning", "data-left-behind", path, `${how} and ${stay(maybe)}: check whose ${maybe.length === 1 ? "it is" : "they are"}`);
    }

    // Rows that go, and may be someone else's too.
    const named = namedLinks(table).map((l) => l.column);
    const own = links.length > 0 ? links : people.has(table.name) ? [] : named;
    const holdsMore = table.columns.some((c) => !own.includes(c) && !c.primaryKey && !refs.some((r) => r.columns.includes(c.name)) && !isId(c) && !TIME_WORDS.has(tokenize(c.name).at(-1) ?? ""));
    if (holdsMore) {
      const direct = links.filter((l) => refOf(l).onDelete === "cascade");
      // created_by and approved_by say who did something to the row, not whose it is.
      const others = links.filter((l) => linkRole(l).at(-1) !== "by" && !(direct.length === 1 && l === direct[0]));
      if (direct.length > 0 && others.length > 0) {
        add("warning", "others-rows-deleted", `${table.name}.${direct.map((l) => l.name).join(", ")}`, `deletes the whole ${table.name} row, which also points at a person through ${list(links.filter((l) => !direct.includes(l) || direct.length > 1).map((l) => l.name))}`);
      }
      for (const ref of cascades) {
        const target = resolve(ref.table);
        // A foreign key that includes the person's column makes both rows the same person's.
        if (people.has(target) || own.length === 0 || ref.columns.some((c) => own.some((l) => l.name === c))) continue;
        add("warning", "others-rows-deleted", `${table.name}.${ref.columns.join(", ")}`, `goes with the ${target} row it points at, even if ${list(own.map((l) => l.name))} is someone else`);
      }
    }
    for (const ref of refs) {
      if (ref.onDelete === "cascade" && resolve(ref.table) === table.name && people.has(table.name)) {
        add("warning", "others-rows-deleted", `${table.name}.${ref.columns.join(", ")}`, `deletes the ${table.name} rows of other people who point at this one`);
      }
    }

    // Rows nothing in the database deletes or clears.
    if (links.length === 0 && !goes.has(table.name)) {
      const strong = personal.filter((x) => x.guess.confidence === "strong").map((x) => x.column.name);
      if (named.length > 0) add("warning", "rows-not-linked", `${table.name}.${named.map((c) => c.name).join(", ")}`, strong.length > 0 ? `has no foreign key, and the rows hold ${list(strong)}` : "has no foreign key");
      else if (strong.length > 0) add("warning", "no-link-to-person", table.name, `holds ${list(strong)}`);
      else if (table.columns.some((c) => isLoginIdentifier(table, c))) add("warning", "no-link-to-person", table.name, "keeps the email address or phone number each login code was sent to, in identifier");
    } else if (people.has(table.name) && links.length === 0) {
      // customers.user_id next to a users table, with no foreign key.
      const subject = subjectOf(table, people, schema).column;
      if (subject && named.includes(subject) && !subject.primaryKey) add("warning", "rows-not-linked", `${table.name}.${subject.name}`, "has no foreign key");
    }
  }
  if (schema.supabaseStorage && people.size > 0) {
    for (const f of schema.supabaseStorage.sqlDeletes) {
      const files = f.tables.filter((t) => t.startsWith("storage."));
      const account = f.tables.filter((t) => people.has(resolve(t)));
      add(
        account.length > 0 ? "error" : "warning",
        "storage-sql-delete",
        `${f.function}()`,
        `deletes from ${list(files)}, which Supabase refuses, so the whole function fails${account.length > 0 ? " and the account isn't deleted" : ""}`,
      );
    }
    add("warning", "files-left-behind", "storage.objects", "has no foreign key to auth.users in current Supabase projects, so files a person uploaded stay");
  }

  // profiles goes with auth.users, so it isn't an account of its own.
  const cascadesFrom = (name: string) => (byName.get(name)?.references ?? []).some((r) => r.onDelete === "cascade" && resolve(r.table) !== name && people.has(resolve(r.table)));
  const roots = [...people].filter((t) => !cascadesFrom(t));
  return {
    people: roots.length > 0 ? roots : [...people],
    deleted: [...goes].filter((t) => !people.has(t) || (roots.length > 0 && !roots.includes(t))),
    kept,
    findings: [...errors, ...warnings],
  };
}

const isId = (c: SchemaColumn) => tableNames(c).some((n) => n === "id" || n === "_id");

/** Each kind of finding: what it means, and what to do about it. */
const KINDS: Record<DeletionCode, { title: string; fix: string }> = {
  "deletion-blocked": {
    title: "The deletion can fail",
    fix: "Delete or clean up these rows first, or change the foreign key: CASCADE if they should go too, SET NULL (on a column that allows it) if they must stay.",
  },
  "data-left-behind": {
    title: "Personal data stays after the account is gone",
    fix: "Erase these columns first and delete the account last, in one transaction. Afterwards nothing says whose the rows were.",
  },
  "others-rows-deleted": {
    title: "Other people's rows may go too",
    fix: "If the other person should keep the row, use SET NULL and erase only the leaving person's columns.",
  },
  "rows-not-linked": {
    title: "No foreign key, so the rows stay unless your code deletes them",
    fix: "Make sure your deletion code covers each of these tables.",
  },
  "no-link-to-person": {
    title: "Personal data with nothing that says whose it is",
    fix: "Find these rows another way, such as by email, before the account goes.",
  },
  "storage-sql-delete": {
    title: "A function deletes stored files with SQL",
    fix: "Take that DELETE out of the function, and delete the files through the Storage API from your server before calling it. SQL would only remove the record of a file, not the file.",
  },
  "files-left-behind": {
    title: "Stored files stay unless your code deletes them",
    fix: "Delete the person's files through the Storage API, before the account goes.",
  },
};

function wrap(text: string, first: string, rest: string): string[] {
  const lines: string[] = [];
  let line = first;
  let empty = true;
  for (const word of text.split(" ")) {
    if (!empty && line.length + 1 + word.length > 100) {
      lines.push(line);
      line = rest + word;
    } else line += empty ? word : ` ${word}`;
    empty = false;
  }
  return [...lines, line];
}

/** The report `dpdp-kit check-deletion` prints. */
export function formatDeletionReport(report: DeletionReport): string {
  if (report.people.length === 0 && report.findings.length === 0) {
    return "Found no table of people (users, customers, profiles) and no column that points at one, so there's nothing to check.";
  }
  const out: string[] = [];
  if (report.people.length > 0) out.push(...wrap(`When a row in ${list(report.people)} is deleted:`, "", ""), "");
  for (const level of ["error", "warning"] as const) {
    for (const code of Object.keys(KINDS) as DeletionCode[]) {
      const found = report.findings.filter((f) => f.level === level && f.code === code);
      if (found.length === 0) continue;
      out.push(`${level === "error" ? "✖" : "⚠"} ${KINDS[code].title}`);
      for (const f of found) out.push(...wrap(`${f.path} ${f.message}`, "    - ", "      "));
      out.push(...wrap(KINDS[code].fix, "  → ", "    "), "");
    }
  }
  if (report.deleted.length > 0) out.push(...wrap(`Deleted with the account: ${report.deleted.join(", ")}`, "", "  "));
  if (report.kept.length > 0) out.push(...wrap(`Kept, with the link cleared: ${report.kept.join(", ")}`, "", "  "));
  if (report.deleted.length + report.kept.length > 0) out.push("");
  const errors = report.findings.filter((f) => f.level === "error").length;
  out.push(report.findings.length === 0 ? "✔ No problems found in the schema." : `${errors} problem(s), ${report.findings.length - errors} to check`);
  out.push("This reads the schema only: code that erases rows before the account can already handle some of these.");
  return out.join("\n");
}
