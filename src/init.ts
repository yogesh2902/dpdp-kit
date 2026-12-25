import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import { aboutWhom, ID_COLUMNS, linkRole, namedLinks, peopleTables, type Subject, subjectOf, tableIndex, tableNames as names } from "./people.js";
import type { PersonalGuess } from "./personal.js";
import { CONFIG_FILES, type CommandSpec, findConfig, loadSchema, parseArgs } from "./run-audit.js";
import { eraseConflict, guessColumn, OWN_TABLE_PREFIX, type Schema, type SchemaColumn, type SchemaTable } from "./schema-check.js";

/** Names a guess matches that can tell you the person is under 18. */
const CHILD_SIGNALS = new Set(["date of birth", "birth date", "birthdate", "birthday", "dob", "age"]);

/**
 * What a field becomes when it's erased, when NULL won't do: `"redact"`, a per-person placeholder
 * email or username (`erased-<id>@invalid`, `erased-<id>`, since those columns are often UNIQUE too),
 * or a typed value.
 */
export type InitErase = "redact" | "email-placeholder" | "username-placeholder" | { value: 0 | false };

/** One field of the data map `dpdp-kit init` writes. */
export interface InitField {
  column: SchemaColumn;
  guess: PersonalGuess;
  erase?: InitErase;
  /** Why someone should look at this field before relying on it. */
  todo?: string;
}

/** One table of the data map, or (without `subject`) one `init` couldn't link to a person. */
export interface InitTable {
  table: SchemaTable;
  subject?: SchemaColumn;
  /** Why someone should check `subject`: other columns point at a person too. */
  subjectTodo?: string;
  /** The data map key, when the table is mapped more than once: `games_white`. */
  key?: string;
  /** The row is someone else's too: an account deletion keeps it and erases only these fields. */
  shared?: boolean;
  fields: InitField[];
}

/** A table whose rows belong to a person, though none of its column names look personal: `wallets.user_id` and `balance`. */
export interface InitUnmappedTable {
  table: SchemaTable;
  /** The columns that say whose rows they are, the likeliest first. */
  links: SchemaColumn[];
}

/** What `dpdp-kit init` found in a schema, before it's written out as a config. */
export interface InitPlan {
  tables: InitTable[];
  /** Tables linked to a person that `init` can't map by itself. The draft lists them in a TODO. */
  unmapped: InitUnmappedTable[];
  /** Tables that belong to a person only through another: `order_items` through `orders`. The data map can't hold them. */
  indirect: { table: SchemaTable; through: string }[];
  /** `notPersonal` entries, for columns in tables with no subject column. */
  notPersonal: string[];
  /** The schema links to Supabase's `auth.users`, which holds sign-in emails and phone numbers. */
  authUsers?: boolean;
}

/**
 * An erase setting this column can take, judged by the same check as `dpdp-kit audit --schema`:
 * the default (NULL) where the column allows it, else `"redact"` for text, else a typed value.
 */
function eraseFor(column: SchemaColumn, guess: PersonalGuess): { erase?: InitErase; todo?: string } {
  if (!eraseConflict(undefined, column)) return {};
  // Email columns are often UNIQUE too, so each erased row gets its own placeholder.
  if (guess.matched === "email" && !eraseConflict("redact", column)) {
    return { erase: "email-placeholder" };
  }
  if ((guess.matched === "username" || guess.matched === "user name") && !eraseConflict("redact", column)) {
    return { erase: "username-placeholder" };
  }
  if (!eraseConflict("redact", column)) {
    return column.type === "string" ? { erase: "redact" } : { erase: "redact", todo: `${column.name} is NOT NULL: check it accepts the text "[erased]", or set erase: { value: … }` };
  }
  for (const value of [0, false] as const) {
    if (!eraseConflict({ value }, column)) return { erase: { value }, todo: `${column.name} is NOT NULL: check ${JSON.stringify(value)} is right for an erased value` };
  }
  return {};
}

/**
 * Rows that several people share, mapped once per person: `games_white` by `white_user_id` with
 * `white_name`, and `games_black` by `black_user_id` with `black_name`. Each keeps the row for the
 * others when its person goes. A link with no role (`user_id`, next to `reviewed_by` and
 * `reviewed_by_name`) is whose row it is, so its entry deletes the row as usual.
 *
 * Undefined when the names don't say which columns are whose, or when the database deletes the row
 * with one of them anyway (`ON DELETE CASCADE`): then it's one entry, with a TODO.
 */
function splitShared(table: SchemaTable, subject: Subject, fields: InitField[], isLinked: (table: string) => boolean): InitTable[] | undefined {
  const links = subject.others ? [subject.column!, ...subject.others] : namedLinks(table).map((l) => l.column);
  if (!subject.column || links.length < 2) return undefined;
  const owner = links.find((l) => linkRole(l).length === 0);
  const groups = new Map<SchemaColumn, InitField[]>();
  const rest: InitField[] = [];
  for (const field of fields) {
    const about = aboutWhom(field.column, links);
    if (about?.byRole) groups.set(about.link, [...(groups.get(about.link) ?? []), field]);
    else rest.push(field);
  }
  if (groups.size === 0 || (owner && rest.length === 0)) return undefined;
  // Only the owner's own link may take the row with it.
  const goesAnyway = (table.references ?? []).some((r) => r.onDelete === "cascade" && isLinked(r.table) && !(owner && r.columns.length === 1 && r.columns[0] === owner.name));
  if (goesAnyway) return undefined;
  const shared = links
    .filter((l) => groups.has(l))
    .map((l): InitTable => ({ table, key: `${table.name}_${linkRole(l).join("_")}`, subject: l, shared: true, fields: groups.get(l)! }));
  const alone = links.filter((l) => l !== owner && !groups.has(l)).map((l) => l.name);
  if (owner) {
    shared[0]!.subjectTodo =
      `${table.name} rows are mapped by ${owner.name}, and these columns are about someone else, so when that person deletes their account the row stays and only they are erased. ` +
      (alone.length > 0 ? `Rows that point at a person only through ${alone.join(" or ")} aren't in that person's access or erasure requests. ` : "") +
      `Check that's right: ${SHARED_DOCS}`;
    return [{ table, subject: owner, fields: rest }, ...shared];
  }
  // shipping_address between a buyer_id and a seller_id: whose it is, only you know.
  shared[0]!.fields.push(...rest.map((f) => ({ ...f, todo: [f.todo, `check this is about the person in ${shared[0]!.subject!.name}`].filter(Boolean).join("; ") })));
  shared[0]!.subjectTodo =
    `${table.name} rows belong to more than one person, so the table is mapped once for each: when one of them deletes their account, the row stays and only their columns are erased. ` +
    (alone.length > 0 ? `No personal-looking column goes with ${alone.join(" or ")}, so map that person's part yourself. ` : "") +
    `Check that's right: ${SHARED_DOCS}`;
  return shared;
}

const SHARED_DOCS = "https://dpdp-kit.js.org/docs/erasure/#rows-two-people-share";

/** Read a schema the way `dpdp-kit init` does: which tables hold personal data, whose it is, and how to erase it. */
export function planInit(schema: Schema): InitPlan {
  const tables = schema.tables.filter((t) => !t.name.startsWith(OWN_TABLE_PREFIX));
  const people = peopleTables(schema);
  const { resolve } = tableIndex(schema);
  const plan: InitPlan = { tables: [], unmapped: [], indirect: [], notPersonal: [] };
  if (!tableIndex(schema).byName.has("auth.users") && schema.tables.some((t) => t.references?.some((r) => r.table === "auth.users"))) plan.authUsers = true;
  const isLinked = (name: string) => {
    const target = tableIndex(schema).byName.get(name);
    return people.has(resolve(name)) || (target !== undefined && subjectOf(target, people, schema).column !== undefined);
  };
  // The people themselves first (users), then what refers to them.
  for (const table of [...tables.filter((t) => people.has(t.name)), ...tables.filter((t) => !people.has(t.name))]) {
    const found = subjectOf(table, people, schema);
    const { column: subject, others = [], todo: subjectTodo } = found;
    const fields: InitField[] = [];
    for (const column of table.columns) {
      if (column === subject || names(column).some((n) => ID_COLUMNS.has(n))) continue;
      const guess = guessColumn(table, column, people, resolve);
      if (!guess) continue;
      const { erase, todo } = eraseFor(column, guess);
      const confirm = guess.confidence === "weak" ? "confirm this is personal data" : undefined;
      fields.push({ column, guess, ...(erase ? { erase } : {}), ...(confirm || todo ? { todo: [confirm, todo].filter(Boolean).join("; ") } : {}) });
    }
    if (fields.length === 0) {
      if (subject && !table.view) plan.unmapped.push({ table, links: [subject, ...others] });
      else if (!table.view) {
        // Not products by created_by: that says who added the row, not whose it is.
        const parent = table.references?.map((r) => tableIndex(schema).byName.get(r.table)).find((t) => {
          const whose = t && t !== table && !people.has(t.name) ? subjectOf(t, people, schema).column : undefined;
          return whose !== undefined && linkRole(whose).at(-1) !== "by";
        });
        if (parent) plan.indirect.push({ table, through: parent.name });
      }
      continue;
    }
    const shared = people.has(table.name) ? undefined : splitShared(table, found, fields, isLinked);
    if (shared) {
      plan.tables.push(...shared);
      continue;
    }
    plan.tables.push({ table, ...(subject ? { subject } : {}), ...(subjectTodo ? { subjectTodo } : {}), fields });
    if (!subject) plan.notPersonal.push(...fields.map((f) => `${table.name}.${f.column.name}`));
  }
  return plan;
}

const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;
const prop = (name: string) => (IDENTIFIER.test(name) ? name : JSON.stringify(name));

function fieldLine(f: InitField): string {
  const parts = [`category: ${JSON.stringify(f.guess.category)}`, `purposes: ["account"]`];
  if (CHILD_SIGNALS.has(f.guess.matched)) parts.push("childSignal: true");
  if (f.erase === "redact") parts.push(`erase: "redact"`);
  else if (f.erase === "email-placeholder") parts.push("erase: { value: ({ subjectId }) => `erased-${subjectId}@invalid` }");
  else if (f.erase === "username-placeholder") parts.push("erase: { value: ({ subjectId }) => `erased-${subjectId}` }");
  else if (f.erase) parts.push(`erase: { value: ${JSON.stringify(f.erase.value)} }`);
  return `${prop(f.column.name)}: { ${parts.join(", ")} },${f.todo ? ` // TODO: ${f.todo}` : ""}`;
}

/** A comment, wrapped at about 100 columns. */
function wrap(text: string, prefix: string): string[] {
  const lines: string[] = [];
  let line = "";
  for (const word of text.split(" ")) {
    if (line && prefix.length + line.length + 1 + word.length > 100) {
      lines.push(prefix + line);
      line = word;
    } else line = line ? `${line} ${word}` : word;
  }
  if (line) lines.push(prefix + line);
  return lines;
}

function tableLines(t: InitTable): string[] {
  const subject = t.subject ? JSON.stringify(t.subject.name) : `"TODO"`;
  return [
    `${prop(t.key ?? t.table.name)}: {`,
    `  table: ${JSON.stringify(t.table.name)},`,
    ...(t.subjectTodo ? wrap(`TODO: ${t.subjectTodo}`, "  // ") : []),
    `  subject: ${subject},`,
    `  fields: {`,
    ...t.fields.map((f) => `    ${fieldLine(f)}`),
    `  },`,
    ...(t.shared ? [`  legalHold: { reason: "The row is someone else's too", keep: "0d", then: "anonymise" }, // keeps the row, erases these fields`] : []),
    `},`,
  ];
}

/** One line of the TODO that lists unmapped tables: `- wallets, by user_id: balance, currency`. */
function unmappedLines({ table, links }: InitUnmappedTable): string[] {
  const rest = table.columns.filter((c) => !links.includes(c) && !names(c).some((n) => ID_COLUMNS.has(n))).map((c) => c.name);
  const text = `${table.name}, by ${links.map((c) => c.name).join(" or ")}${rest.length > 0 ? `: ${rest.join(", ")}` : ""}`;
  return wrap(text, "//   ").map((line, i) => (i === 0 ? line.replace("//   ", "// - ") : line));
}

export interface InitOptions {
  /** The Data Fiduciary's name, e.g. from package.json. */
  name: string;
  /** The schema file, as the user would type it, for the comment at the top. */
  schemaPath?: string;
}

/**
 * Write a starter `dpdp.config.ts` from your schema: personal-looking columns mapped to one
 * purpose, with TODOs where a person has to decide. `dpdp-kit audit --schema` on the same schema
 * reports no errors; its warnings are what only you can fill in.
 */
export function initConfig(schema: Schema, options: InitOptions): string {
  return renderConfig(planInit(schema), options);
}

function renderConfig(plan: InitPlan, options: InitOptions): string {
  const linked = plan.tables.filter((t) => t.subject);
  // Tables with only weak guesses (products.name) just go in notPersonal.
  const unlinked = plan.tables.filter((t) => !t.subject && t.fields.some((f) => f.guess.confidence === "strong"));
  const audit = `npx dpdp-kit audit${options.schemaPath ? ` --schema ${options.schemaPath}` : ""}`;
  const indent = (lines: string[], by: string) => lines.map((l) => `${by}${l}`);
  const out = [
    `import { defineConfig } from "dpdp-kit";`,
    ``,
    `/**`,
    ` * What personal data you hold, why, and for how long.`,
    ` *`,
    ` * \`dpdp-kit init\` started this${options.schemaPath ? ` from ${options.schemaPath}` : ""}, guessing from column names. Check`,
    ` * every TODO, and add the columns it didn't recognise (a balance, a score). Then run:`,
    ` *   ${audit}`,
    ` * The warnings it still shows are what only you can fill in: grievance and DPO contacts, how`,
    ` * people make requests, and your security safeguards. See https://dpdp-kit.js.org/docs/config/`,
    ` *`,
    ` * erase: "redact" is for NOT NULL text columns: erasing writes "[erased]" instead of NULL.`,
    ` * If a table's rows should go when their purposes end (ratings, say), set erase: "rows" on it.`,
    ` */`,
    `export default defineConfig({`,
    `  fiduciary: {`,
    `    name: ${JSON.stringify(options.name)}, // TODO: your organisation's name, as people should see it in notices`,
    `  },`,
    `  purposes: {`,
    `    // TODO: split this into the purposes you really have (account, orders, marketing…). Whether each`,
    `    // rests on consent or on a legitimate use under Section 7 is your company's decision, not the kit's.`,
    `    account: { basis: "consent", retain: "while-active", description: "TODO: what this purpose is for, in plain words" },`,
    `  },`,
    `  data: {`,
    ...indent(linked.flatMap(tableLines), "    "),
  ];
  if (plan.authUsers) {
    out.push(
      `    // TODO: Supabase keeps sign-in emails and phone numbers in auth.users. Your SQL doesn't create`,
      `    // that table, so the audit can't see its columns or warn about them. Map the ones you hold:`,
      ...indent(
        [
          `auth_users: {`,
          `  table: "auth.users",`,
          `  subject: "id",`,
          `  fields: {`,
          `    email: { category: "contact", purposes: ["account"] },`,
          `    phone: { category: "contact", purposes: ["account"] },`,
          `  },`,
          `},`,
        ],
        "    // ",
      ),
    );
  }
  if (plan.unmapped.length > 0) {
    out.push(
      `    // TODO: these tables' rows belong to a person too, but no column name in them looks personal, so`,
      `    // they aren't mapped. What they say about someone (a balance, an order) is personal data: map`,
      `    // those tables above, or they'll be missing from the person's access and erasure requests. If`,
      `    // the rows mean nothing without the person, use erase: "rows". audit --schema warns about each`,
      `    // until it's mapped, or listed in notPersonal as "table.*".`,
      ...indent(plan.unmapped.flatMap(unmappedLines), "    "),
    );
  }
  if (plan.indirect.length > 0) {
    out.push(
      `    // TODO: these tables have no column with the person's id, so they can't be mapped: they belong to`,
      `    // someone through another table. Add them to what you send for an access request yourself, and`,
      `    // use ON DELETE CASCADE so they go when the other table's rows do:`,
      ...plan.indirect.map((t) => `    // - ${t.table.name}, through ${t.through}`),
    );
  }
  for (const t of unlinked) {
    out.push(
      `    // TODO: ${t.table.name} holds personal data, but has no column saying whose rows they are (a user_id,`,
      `    // customer_id or a reference to your users table). Set subject, uncomment, and remove`,
      `    // its columns from notPersonal below.`,
      ...indent(tableLines(t), "    // "),
    );
  }
  out.push(`  },`);
  if (plan.notPersonal.length > 0) {
    out.push(
      `  // TODO: these columns' names look personal, but init couldn't tell whose data they hold. Listing`,
      `  // them here hides them from the audit, so map them under data, or confirm they aren't personal.`,
      `  notPersonal: [${plan.notPersonal.map((n) => JSON.stringify(n)).join(", ")}],`,
    );
  }
  out.push(`  minimumRetention: "1y", // Rule 8(3)`, `});`, ``);
  return out.join("\n");
}

/** Where `dpdp-kit init` and `check-deletion` look for a schema without `--schema`, in order. */
export function detectSchema(cwd: string): string | undefined {
  const at = (p: string) => (existsSync(resolve(cwd, p)) ? p : undefined);
  const prismaDir = at("prisma/schema");
  const fromPrisma = at("prisma/schema.prisma") ?? (prismaDir && statSync(resolve(cwd, prismaDir)).isDirectory() ? prismaDir : undefined);
  if (fromPrisma) return fromPrisma;
  const drizzleConfig = readdirSync(cwd).find((f) => /^drizzle\.config\.(ts|mts|cts|js|mjs|cjs|json)$/.test(f));
  if (drizzleConfig) {
    // `migrations: { schema: "drizzle" }` names a database schema, not the schema files.
    const text = readFileSync(resolve(cwd, drizzleConfig), "utf8").replace(/\bmigrations\s*:\s*\{[^}]*\}/g, "");
    const value = /(?:^|[\s,{])["']?schema["']?\s*:\s*(\[[^\]]*\]|["'`][^"'`]+["'`])/.exec(text)?.[1];
    const paths = value ? [...value.matchAll(/["'`]([^"'`]+)["'`]/g)].map((m) => m[1]!) : [];
    // Several files or a glob: init reads one file or folder, so ask for --schema.
    if (paths.length === 1 && !paths[0]!.includes("*") && existsSync(resolve(cwd, paths[0]!))) return paths[0]!.replace(/^\.\//, "");
  }
  // Supabase: declarative schemas, else the migrations that build the tables, else .sql files kept
  // in supabase/ itself. Only .sql is read there: never the Edge Functions in supabase/functions.
  const sqlDir = (p: string) => (at(p) && statSync(resolve(cwd, p)).isDirectory() && readdirSync(resolve(cwd, p)).some((f) => f.endsWith(".sql")) ? p : undefined);
  return at("src/db/schema.ts") ?? at("src/models.ts") ?? sqlDir("supabase/schemas") ?? sqlDir("supabase/migrations") ?? sqlDir("supabase");
}

export const SCHEMA_PLACES = "prisma/schema.prisma, prisma/schema/, the schema in drizzle.config.*, src/db/schema.ts, src/models.ts, supabase/schemas/, supabase/migrations/ and .sql files in supabase/";

export const INIT_COMMAND: CommandSpec = {
  name: "init",
  options: { "--schema": "value", "--out": "value", "--stdout": "switch", "--force": "switch" },
  usage: `Usage: dpdp-kit init [--schema <file>] [--out <file>] [--stdout] [--force]

Writes a starter dpdp.config.ts from your schema: personal-looking columns mapped to one purpose,
with TODOs where you have to decide. Then run dpdp-kit audit --schema on the same schema.

Without --schema it looks, in this order, for
  ${SCHEMA_PLACES}.
It won't overwrite a config unless you pass --force.

Options:
  --schema <file>   Drizzle schema file (Postgres, MySQL or SQLite) or a folder of them, Prisma schema
                    (schema.prisma or a folder of .prisma files), a file that exports Mongoose models,
                    or plain SQL (a .sql file, or a folder of them such as supabase/migrations)
  --out <file>      Where to write the config (default: dpdp.config.ts)
  --stdout          Print the config instead of writing it
  --force           Overwrite a config that already exists
  -h, --help        Show this help
`,
};

function packageName(cwd: string): string | undefined {
  try {
    const { name } = JSON.parse(readFileSync(resolve(cwd, "package.json"), "utf8")) as { name?: unknown };
    return typeof name === "string" && name ? name : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Run `dpdp-kit init`: read the schema and write a starter config. Returns 1 when there's no
 * schema, a config already exists and `--force` isn't given, or an option is unknown or missing
 * its value. `--help` prints the usage and writes nothing.
 */
export async function runInit(argv: readonly string[], cwd: string, log: (line: string) => void): Promise<number> {
  const args = parseArgs(argv, INIT_COMMAND, log);
  if (typeof args === "number") return args;
  const stdout = args.switches.has("--stdout");
  const outFlag = args.values["--out"];
  const out = resolve(cwd, outFlag ?? "dpdp.config.ts");
  // Writing to one of the default names would leave two configs, and the audit reads the first.
  const defaultName = !outFlag || CONFIG_FILES.includes(relative(cwd, out));
  if (!stdout && !args.switches.has("--force")) {
    const existing = existsSync(out) ? out : defaultName ? findConfig(cwd) : undefined;
    if (existing) {
      log(`${relative(cwd, existing)} already exists. Pass --force to overwrite it, or --stdout to print the new config instead.`);
      return 1;
    }
  }
  const schemaPath = args.values["--schema"] ?? detectSchema(cwd);
  if (!schemaPath) {
    log(
      `No schema found. Looked for ${SCHEMA_PLACES}.\n` +
        "Point at yours with --schema: a Drizzle schema file, a Prisma schema, a file that exports Mongoose models, or SQL (a .sql file or a folder of them).",
    );
    return 1;
  }
  if (!existsSync(resolve(cwd, schemaPath))) {
    log(`Schema file not found: ${schemaPath}`);
    return 1;
  }
  const plan = planInit(await loadSchema(resolve(cwd, schemaPath), stdout ? undefined : log));
  const text = renderConfig(plan, { name: packageName(cwd) ?? "TODO", schemaPath });
  if (stdout) {
    log(text.trimEnd());
    return 0;
  }
  writeFileSync(out, text);
  const fields = plan.tables.filter((t) => t.subject).flatMap((t) => t.fields);
  const unlinked = plan.tables.filter((t) => !t.subject && t.fields.some((f) => f.guess.confidence === "strong")).map((t) => t.table.name);
  const lines = [
    `Wrote ${relative(cwd, out)} from ${schemaPath}: ${fields.length} field(s) in ${new Set(plan.tables.filter((t) => t.subject).map((t) => t.table)).size} table(s), ${fields.filter((f) => f.todo).length} to check.`,
  ];
  if (unlinked.length > 0) lines.push(`No subject column found for ${unlinked.join(", ")}: see the TODOs.`);
  if (plan.unmapped.length > 0) {
    lines.push(`Not mapped, though their rows belong to a person: ${plan.unmapped.map((t) => t.table.name).join(", ")}. See the TODO under data.`);
  }
  const picked = findConfig(cwd);
  const auditCommand = `npx dpdp-kit audit${picked !== out ? ` --config ${relative(cwd, out)}` : ""} --schema ${schemaPath}`;
  lines.push(`Next: read the TODOs, then run ${auditCommand}`);
  log(lines.join("\n"));
  return 0;
}
