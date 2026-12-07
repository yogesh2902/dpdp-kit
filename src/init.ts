import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import { guessPersonal, type PersonalGuess, tokenize } from "./personal.js";
import { CONFIG_FILES, type CommandSpec, findConfig, loadSchema, parseArgs } from "./run-audit.js";
import { eraseConflict, OWN_TABLE_PREFIX, type Schema, type SchemaColumn, type SchemaTable, strongest } from "./schema-check.js";

/** Tables that hold people themselves: their own id is the subject column. */
const PEOPLE_TABLES = new Set(["user", "customer", "member", "person", "people", "client", "subscriber", "patient", "student", "employee"]);

/** `user_id`, `customerId`, `owner_user_id`, `student_id`: a column that says whose row it is. (`client_id` is too often an OAuth client.) */
const SUBJECT_WORDS = new Set([...[...PEOPLE_TABLES].filter((w) => w !== "client"), "owner"]);

/** Names a guess matches that can tell you the person is under 18. */
const CHILD_SIGNALS = new Set(["date of birth", "birth date", "birthdate", "birthday", "dob", "age"]);

const ID_COLUMNS = new Set(["id", "_id"]);

/**
 * What a field becomes when it's erased, when NULL won't do: `"redact"`, a per-person placeholder
 * email (`erased-<id>@invalid`, since email columns are often UNIQUE too), or a typed value.
 */
export type InitErase = "redact" | "email-placeholder" | { value: 0 | false };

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
  fields: InitField[];
}

/** What `dpdp-kit init` found in a schema, before it's written out as a config. */
export interface InitPlan {
  tables: InitTable[];
  /** `notPersonal` entries, for columns in tables with no subject column. */
  notPersonal: string[];
}

const singular = (word: string) => (word.endsWith("s") && !word.endsWith("ss") ? word.slice(0, -1) : word);
const names = (c: { name: string; key?: string }) => (c.key ? [c.name, c.key] : [c.name]);

function isPeopleTable(table: SchemaTable): boolean {
  return names(table).some((n) => {
    const tokens = tokenize(n);
    return tokens.length > 0 && PEOPLE_TABLES.has(singular(tokens[tokens.length - 1]!));
  });
}

/** The singular people word a table is named for: `users` and `org_users` → `user`. */
function peopleWord(table: SchemaTable): string | undefined {
  for (const n of names(table)) {
    const tokens = tokenize(n);
    const last = tokens.length > 0 ? singular(tokens[tokens.length - 1]!) : undefined;
    if (last && PEOPLE_TABLES.has(last)) return last;
  }
  return undefined;
}

/**
 * The column that says whose row it is. A people table's own id, unless the table links to another
 * people table: `project_members.user_id`, `customers.user_id` (when there's a `users` table), or a
 * foreign key to one. Then the person is the one in that other table, and erasure looks them up by
 * the link. A link to a people table outside the schema (`auth.users`) counts too.
 */
function subjectColumn(table: SchemaTable, people: readonly SchemaTable[], known: ReadonlySet<string>): SchemaColumn | undefined {
  const others = people.filter((p) => p !== table);
  // Only tables named for people alone (`users`, not `org_users`) count as where a link points.
  const otherWords = new Set(others.filter((p) => names(p).some((n) => tokenize(n).length === 1)).map(peopleWord));
  const linked = table.columns
    .map((column) => ({ column, tokens: names(column).map(tokenize).find((t) => t.length >= 2 && t[t.length - 1] === "id" && SUBJECT_WORDS.has(t[t.length - 2]!)) }))
    .filter((c) => c.tokens !== undefined)
    .sort((a, b) => a.tokens!.length - b.tokens!.length);
  const otherNames = new Set(others.flatMap(names));
  // A people table the schema doesn't define counts too: Supabase's auth.users, which profiles.id references.
  const external = (ref: string) => !known.has(ref) && isPeopleTable({ name: ref.slice(ref.lastIndexOf(".") + 1), columns: [] });
  const referenced = (table.references ?? [])
    .filter((ref) => ref.columns.length === 1 && (otherNames.has(ref.table) || external(ref.table)))
    .map((ref) => table.columns.find((c) => c.name === ref.columns[0]))
    .find((c) => c !== undefined);
  if (isPeopleTable(table)) {
    // A link to another people table that exists here wins over the table's own id.
    const toOther = referenced ?? linked.find((l) => otherWords.has(l.tokens![l.tokens!.length - 2]!))?.column;
    if (toOther) return toOther;
    const own = table.columns.find((c) => names(c).some((n) => ID_COLUMNS.has(n)));
    if (own) return own;
  }
  if (linked[0]) return linked[0].column;
  return referenced;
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
  const people = tables.filter(isPeopleTable);
  const known = new Set(schema.tables.flatMap(names));
  const plan: InitPlan = { tables: [], notPersonal: [] };
  // The people themselves first (users), then what refers to them.
  for (const table of [...tables.filter(isPeopleTable), ...tables.filter((t) => !isPeopleTable(t))]) {
    const subject = subjectColumn(table, people, known);
    const fields: InitField[] = [];
    for (const column of table.columns) {
      if (column === subject || names(column).some((n) => ID_COLUMNS.has(n))) continue;
      const guess = strongest(guessPersonal(column.name), column.key ? guessPersonal(column.key) : undefined);
      if (!guess) continue;
      const { erase, todo } = eraseFor(column, guess);
      const confirm = guess.confidence === "weak" ? "confirm this is personal data" : undefined;
      fields.push({ column, guess, ...(erase ? { erase } : {}), ...(confirm || todo ? { todo: [confirm, todo].filter(Boolean).join("; ") } : {}) });
    }
    if (fields.length === 0) continue;
    plan.tables.push({ table, ...(subject ? { subject } : {}), fields });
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
  else if (f.erase) parts.push(`erase: { value: ${JSON.stringify(f.erase.value)} }`);
  return `${prop(f.column.name)}: { ${parts.join(", ")} },${f.todo ? ` // TODO: ${f.todo}` : ""}`;
}

function tableLines(t: InitTable): string[] {
  const subject = t.subject ? JSON.stringify(t.subject.name) : `"TODO"`;
  return [
    `${prop(t.table.name)}: {`,
    `  table: ${JSON.stringify(t.table.name)},`,
    `  subject: ${subject},`,
    `  fields: {`,
    ...t.fields.map((f) => `    ${fieldLine(f)}`),
    `  },`,
    `},`,
  ];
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
    ` * every TODO, then run:`,
    ` *   ${audit}`,
    ` * The warnings it still shows are what only you can fill in: grievance and DPO contacts, how`,
    ` * people make requests, and your security safeguards. See https://dpdp-kit.js.org/docs/config/`,
    ` *`,
    ` * erase: "redact" is for NOT NULL text columns: erasing writes "[erased]" instead of NULL.`,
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
  const picked = findConfig(cwd);
  const auditCommand = `npx dpdp-kit audit${picked !== out ? ` --config ${relative(cwd, out)}` : ""} --schema ${schemaPath}`;
  lines.push(`Next: read the TODOs, then run ${auditCommand}`);
  log(lines.join("\n"));
  return 0;
}
