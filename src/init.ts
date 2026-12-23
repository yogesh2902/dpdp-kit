import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import { ID_COLUMNS, isPeopleTable, PEOPLE_WORDS, peopleTables, personLinks, tableIndex, tableNames as names } from "./people.js";
import { type PersonalGuess, tokenize } from "./personal.js";
import { CONFIG_FILES, type CommandSpec, findConfig, loadSchema, parseArgs } from "./run-audit.js";
import { eraseConflict, guessColumn, OWN_TABLE_PREFIX, type Schema, type SchemaColumn, type SchemaTable } from "./schema-check.js";

/** `user_id`, `customerId`, `owner_user_id`, `student_id`: a column that says whose row it is. (`client_id` is too often an OAuth client.) */
const SUBJECT_WORDS = new Set([...[...PEOPLE_WORDS].filter((w) => w !== "client"), "owner"]);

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
  /** `notPersonal` entries, for columns in tables with no subject column. */
  notPersonal: string[];
  /** The schema links to Supabase's `auth.users`, which holds sign-in emails and phone numbers. */
  authUsers?: boolean;
}

const singular = (word: string) => (word.endsWith("s") && !word.endsWith("ss") ? word.slice(0, -1) : word);

/** The singular people word a table is named for: `users` and `org_users` → `user`. */
function peopleWord(table: SchemaTable): string | undefined {
  for (const n of names(table)) {
    const tokens = tokenize(n);
    const last = tokens.length > 0 ? singular(tokens[tokens.length - 1]!) : undefined;
    if (last && PEOPLE_WORDS.has(last)) return last;
  }
  return undefined;
}

/** `user_id`, `person`, `owner_user_id`: a column named for whose row it is. */
const personNamed = (column: SchemaColumn) => names(column).some((n) => tokenize(n).some((t) => SUBJECT_WORDS.has(singular(t))));

interface Subject {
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
function subjectOf(table: SchemaTable, people: ReadonlySet<string>, schema: Schema): Subject {
  const isPeople = people.has(table.name);
  const column = (name: string) => table.columns.find((c) => c.name === name)!;
  const links = personLinks(table, people, schema).map(column);
  const rank = (c: SchemaColumn) => (personNamed(c) ? 2 : 0) + (c.primaryKey ? 1 : 0);
  const byRank = [...links].sort((a, b) => rank(b) - rank(a));
  // Columns named for a person, with no foreign key saying where they point: `orders.user_id`.
  const named = table.columns
    .map((c) => ({ c, tokens: names(c).map(tokenize).find((t) => t.length >= 2 && t[t.length - 1] === "id" && SUBJECT_WORDS.has(t[t.length - 2]!)) }))
    .filter((x) => x.tokens !== undefined && !links.includes(x.c))
    .sort((a, b) => a.tokens!.length - b.tokens!.length);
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
        .filter((p) => p !== table && isPeopleTable(p) && names(p).some((n) => tokenize(n).length === 1))
        .map(peopleWord),
    );
    const toOther = named.find((l) => otherWords.has(l.tokens![l.tokens!.length - 2]!))?.c;
    if (toOther) return { column: toOther };
    const own = table.columns.find((c) => c.primaryKey && table.columns.filter((x) => x.primaryKey).length === 1) ?? table.columns.find((c) => names(c).some((n) => ID_COLUMNS.has(n)));
    if (own) return { column: own };
  }
  return named[0] ? { column: named[0].c } : {};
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

/** Read a schema the way `dpdp-kit init` does: which tables hold personal data, whose it is, and how to erase it. */
export function planInit(schema: Schema): InitPlan {
  const tables = schema.tables.filter((t) => !t.name.startsWith(OWN_TABLE_PREFIX));
  const people = peopleTables(schema);
  const { resolve } = tableIndex(schema);
  const plan: InitPlan = { tables: [], unmapped: [], notPersonal: [] };
  if (!tableIndex(schema).byName.has("auth.users") && schema.tables.some((t) => t.references?.some((r) => r.table === "auth.users"))) plan.authUsers = true;
  // The people themselves first (users), then what refers to them.
  for (const table of [...tables.filter((t) => people.has(t.name)), ...tables.filter((t) => !people.has(t.name))]) {
    const { column: subject, others = [], todo: subjectTodo } = subjectOf(table, people, schema);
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
      if (subject) plan.unmapped.push({ table, links: [subject, ...others] });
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
    `${prop(t.table.name)}: {`,
    `  table: ${JSON.stringify(t.table.name)},`,
    ...(t.subjectTodo ? wrap(`TODO: ${t.subjectTodo}`, "  // ") : []),
    `  subject: ${subject},`,
    `  fields: {`,
    ...t.fields.map((f) => `    ${fieldLine(f)}`),
    `  },`,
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
      `    // they aren't mapped, and the audit won't warn about them. What they say about someone (a balance,`,
      `    // an order) is personal data: map those tables above, or they'll be missing from the person's`,
      `    // access and erasure requests. If the rows mean nothing without the person, use erase: "rows".`,
      ...indent(plan.unmapped.flatMap(unmappedLines), "    "),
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

/** Where `dpdp-kit init` looks for a schema without `--schema`, in order. */
function detectSchema(cwd: string): string | undefined {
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

const SCHEMA_PLACES = "prisma/schema.prisma, prisma/schema/, the schema in drizzle.config.*, src/db/schema.ts, src/models.ts, supabase/schemas/, supabase/migrations/ and .sql files in supabase/";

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
    `Wrote ${relative(cwd, out)} from ${schemaPath}: ${fields.length} field(s) in ${plan.tables.filter((t) => t.subject).length} table(s), ${fields.filter((f) => f.todo).length} to check.`,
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
