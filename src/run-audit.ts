import { existsSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { audit, type Issue } from "./audit.js";
import type { DpdpConfig } from "./config.js";
import { formatEvidence, staticEvidence } from "./evidence.js";
import { formatSafeguards, safeguardsReport } from "./safeguards.js";
import { checkSchema, type Schema } from "./schema-check.js";

export const CONFIG_FILES = ["dpdp.config.ts", "dpdp.config.mts", "dpdp.config.js", "dpdp.config.mjs"];

export function findConfig(cwd: string, explicit?: string): string | undefined {
  if (explicit) return resolve(cwd, explicit);
  return CONFIG_FILES.map((f) => resolve(cwd, f)).find((f) => existsSync(f));
}

/** Import a TypeScript or JavaScript file the way the app would, resolving its own imports. */
async function loadModule(file: string): Promise<Record<string, unknown>> {
  const { createJiti } = await import("jiti");
  const jiti = createJiti(pathToFileURL(file).href);
  return (await jiti.import(file)) as Record<string, unknown>;
}

/** Load a config file (TypeScript or JavaScript). Accepts a default export or `export const config`. */
export async function loadConfig(file: string): Promise<DpdpConfig<string>> {
  const mod = (await loadModule(file)) as { default?: { config?: unknown }; config?: unknown };
  // jiti's interop can make `default` the whole module, so try each place a config could be.
  const config = [mod.default, mod.config, mod.default?.config].find(
    (c): c is DpdpConfig<string> => typeof c === "object" && c !== null && "purposes" in c,
  );
  if (!config) {
    throw new Error(`${file} must export a config: \`export default defineConfig({ ... })\``);
  }
  return config;
}

export function formatIssues(issues: readonly Issue[]): string {
  if (issues.length === 0) return "✔ No problems found.";
  const errors = issues.filter((i) => i.level === "error");
  const warnings = issues.filter((i) => i.level === "warning");
  const lines = [...errors, ...warnings].map(
    (i) => `${i.level === "error" ? "✖ error  " : "⚠ warning"}  ${i.path}\n             ${i.message}`,
  );
  lines.push("", `${errors.length} error(s), ${warnings.length} warning(s)`);
  return lines.join("\n");
}

const escapeData = (text: string) => text.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
const escapeProperty = (text: string) => escapeData(text).replace(/:/g, "%3A").replace(/,/g, "%2C");

/**
 * GitHub Actions workflow commands, so each problem shows as an annotation on the pull request.
 * Schema issues point at the schema file and the rest at the config file, relative to the
 * repository root (`GITHUB_WORKSPACE`).
 */
export function formatGithubAnnotations(
  issues: readonly (Partial<Issue> & Pick<Issue, "level" | "path" | "message">)[],
  files: { config: string; schema?: string | undefined },
  root: string,
): string {
  return issues
    .map((issue) => {
      const file = issue.path.startsWith("schema.") && files.schema ? files.schema : files.config;
      const props = [`file=${escapeProperty(relative(root, file))}`, `title=${escapeProperty(`dpdp-kit: ${issue.path}`)}`];
      return `::${issue.level} ${props.join(",")}::${escapeData(issue.message)}`;
    })
    .join("\n");
}

/** Supabase Edge Functions: server code (Deno), never a schema, and never imported. */
const EDGE_FUNCTION = /(^|[\\/])supabase[\\/]functions([\\/]|$)/;

/**
 * Schema files in a folder, as drizzle-kit reads them: every module except declarations, tests and
 * Supabase Edge Functions.
 */
function moduleFiles(dir: string): string[] {
  return readdirSync(dir, { recursive: true, encoding: "utf8" })
    .filter((f) => /\.(ts|mts|cts|js|mjs|cjs)$/.test(f) && !/\.d\.[mc]?ts$/.test(f) && !/(^|[\\/])node_modules[\\/]/.test(f) && !/\.(test|spec)\./.test(f))
    .sort()
    .map((f) => join(dir, f))
    .filter((f) => !EDGE_FUNCTION.test(resolve(f)));
}

/**
 * `dpdp-kit/drizzle`, which needs drizzle-orm. Run through npx in a project that hasn't installed
 * dpdp-kit, this package sits in npx's cache, where drizzle-orm can't be found: then the copy the
 * schema file itself uses is loaded.
 */
async function importDrizzle(schemaFile: string): Promise<typeof import("./drizzle.js")> {
  try {
    return await import("./drizzle.js");
  } catch (err) {
    let drizzle: string;
    try {
      const from = statSync(schemaFile).isDirectory() ? join(schemaFile, "index.js") : schemaFile;
      drizzle = dirname(createRequire(from).resolve("drizzle-orm"));
    } catch {
      throw new Error("--schema reads a Drizzle schema, so drizzle-orm must be installed in this project.", { cause: err });
    }
    const { createJiti } = await import("jiti");
    const jiti = createJiti(import.meta.url, { alias: { "drizzle-orm": drizzle }, tryNative: false, fsCache: false });
    return (await jiti.import("./drizzle.js")) as typeof import("./drizzle.js");
  }
}

/**
 * Load a schema module, or every module in a folder, and read its tables: Mongoose models it
 * exports, or else Drizzle tables.
 */
export async function loadDrizzleSchema(file: string): Promise<Schema> {
  if (EDGE_FUNCTION.test(resolve(file))) {
    throw new Error(`${file} is a Supabase Edge Function, not a schema, so it isn't run. Point --schema at the .sql files that create your tables, e.g. supabase/migrations.`);
  }
  const mod = statSync(file).isDirectory()
    ? Object.assign({}, ...(await Promise.all(moduleFiles(file).map(loadModule))))
    : await loadModule(file);
  const { mongooseSchema } = await import("./mongodb.js");
  const mongoose = mongooseSchema(mod);
  if (mongoose.tables.length > 0) return mongoose;
  const { drizzleSchema } = await importDrizzle(file);
  const schema = drizzleSchema(mod);
  if (schema.tables.length === 0) {
    throw new Error(`${file} exports no Drizzle tables or Mongoose models. Point --schema at the file or folder that defines them.`);
  }
  return schema;
}

/**
 * Read a Prisma schema: a schema.prisma file, or a folder of .prisma files (a multi-file schema,
 * e.g. prisma/schema).
 */
export async function loadPrismaSchema(path: string): Promise<Schema> {
  const files = statSync(path).isDirectory()
    ? readdirSync(path, { recursive: true, encoding: "utf8" })
        .filter((f) => f.endsWith(".prisma"))
        .sort()
        .map((f) => join(path, f))
    : [path];
  const { prismaSchema } = await import("./prisma.js");
  const schema = prismaSchema(files.map((f) => readFileSync(f, "utf8")).join("\n"));
  if (schema.tables.length === 0) throw new Error(`${path} has no Prisma models. Point --schema at schema.prisma.`);
  return schema;
}

/**
 * The file a psql meta-command includes, as an absolute path: `\ir file` relative to the including
 * file, `\i file` to where psql runs (here, the current folder). Other meta-commands include nothing.
 */
function includeOf(text: string, file: string): string | undefined {
  const m = /^(i|include|ir|include_relative)\s+('(?:[^']|'')*'|\S+)/.exec(text);
  if (!m) return undefined;
  const target = m[2]!.startsWith("'") ? m[2]!.slice(1, -1).replaceAll("''", "'") : m[2]!;
  return resolve(m[1] === "ir" || m[1] === "include_relative" ? dirname(file) : process.cwd(), target);
}

const realpath = (file: string) => (existsSync(file) ? realpathSync(file) : undefined);

/**
 * Read plain SQL: a .sql file, or every .sql file in a folder (a migrations folder, such as
 * supabase/migrations), in file name order, which is the order migration tools run them in.
 *
 * psql's `\i` and `\ir` lines are followed: the included file is read in their place. Each file is
 * read once, so a file that includes itself, or two that include each other, stop there. In a
 * folder, a file that another of its files includes is read where it's included, not again on its
 * own: `setup.sql` with `\ir app-schema.sql` reads `app-schema.sql` at that line. Other psql
 * meta-commands, such as `\set` and `\echo`, are skipped.
 */
export async function loadSqlSchema(path: string, log?: (line: string) => void): Promise<Schema> {
  const { metaCommands, sqlSchema } = await import("./sql-schema.js");
  const read = new Set<string>();
  /** A file's SQL with what it includes in place. Empty if it has been read already. */
  const expand = (file: string, from?: string): string => {
    const real = realpath(file);
    if (!real) {
      log?.(`${from ? `${relative(process.cwd(), from)} includes ` : ""}${relative(process.cwd(), file)}, which doesn't exist. Reading the rest without it.`);
      return "";
    }
    if (read.has(real)) return "";
    read.add(real);
    const sql = readFileSync(real, "utf8");
    let out = "";
    let at = 0;
    for (const meta of metaCommands(sql)) {
      out += `${sql.slice(at, meta.start)}\n;\n`;
      at = meta.end;
      const include = includeOf(meta.text, real);
      if (include) out += `${expand(include, real)}\n;\n`;
    }
    return out + sql.slice(at);
  };
  const parts: string[] = [];
  if (statSync(path).isDirectory()) {
    const files = sqlFiles(path).map((f) => realpathSync(join(path, f)));
    const included = new Set(
      files.flatMap((file) => metaCommands(readFileSync(file, "utf8")).map((meta) => realpath(includeOf(meta.text, file) ?? "") ?? "")),
    );
    for (const file of files) if (!included.has(file)) parts.push(expand(file));
    // Files that are only included by each other, in a cycle, are read in name order.
    for (const file of files) parts.push(expand(file));
  } else parts.push(expand(path));
  // A file needn't end with a semicolon, so each one ends its last statement.
  const schema = sqlSchema(parts.join("\n;\n"));
  if (schema.tables.length === 0) {
    throw new Error(`${path} has no CREATE TABLE statements. Point --schema at the .sql file or folder (e.g. supabase/migrations) that creates your tables.`);
  }
  return schema;
}

const sqlFiles = (dir: string) =>
  readdirSync(dir, { recursive: true, encoding: "utf8" })
    .filter((f) => f.endsWith(".sql") && !/(^|[\\/])node_modules[\\/]/.test(f))
    .sort();

/**
 * A Prisma schema (.prisma file or a folder of them), plain SQL (a .sql file, or a folder with .sql
 * files in it), or else a Drizzle or Mongoose schema module (a file, or a folder of them).
 *
 * A folder with .sql files is read as SQL even when it also holds TypeScript or JavaScript, so
 * pointing at `supabase/` never runs its Edge Functions or other server code. `log` says so, and how
 * to read the modules instead: point at the schema file itself.
 */
export function loadSchema(path: string, log?: (line: string) => void): Promise<Schema> {
  const dir = statSync(path).isDirectory();
  const prisma = path.endsWith(".prisma") || (dir && readdirSync(path, { recursive: true, encoding: "utf8" }).some((f) => f.endsWith(".prisma")));
  if (prisma) return loadPrismaSchema(path);
  if (path.endsWith(".sql")) return loadSqlSchema(path, log);
  if (dir && sqlFiles(path).length > 0) {
    const modules = moduleFiles(path);
    if (modules.length > 0) {
      log?.(
        `Reading ${path} as SQL (its .sql files). It also holds code, which isn't run. ` +
          `For a Drizzle schema or Mongoose models instead, point --schema at the file that defines them, e.g. ${relative(process.cwd(), modules[0]!)}.`,
      );
    }
    return loadSqlSchema(path, log);
  }
  return loadDrizzleSchema(path);
}

/** A command's name, its `--help` text, and its options: `"value"` for `--out <file>`, `"switch"` for `--force`. */
export interface CommandSpec {
  name: string;
  usage: string;
  options: Record<string, "value" | "switch">;
}

/** The options a command was given: values by flag (`"--out"`), and the switches that are on. */
export interface ParsedArgs {
  values: Partial<Record<string, string>>;
  switches: Set<string>;
}

/**
 * Read a command's arguments. `--help` or `-h` logs the usage and returns 0; an unknown option, a
 * stray argument, or an option missing its value logs what's wrong and returns 1. Values come as
 * `--out file` or `--out=file`.
 */
export function parseArgs(argv: readonly string[], spec: CommandSpec, log: (line: string) => void): ParsedArgs | number {
  if (argv.includes("--help") || argv.includes("-h")) {
    log(spec.usage.trimEnd());
    return 0;
  }
  const hint = `Run "dpdp-kit ${spec.name} --help" to see its options.`;
  const parsed: ParsedArgs = { values: {}, switches: new Set() };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    const eq = arg.startsWith("--") ? arg.indexOf("=") : -1;
    const flag = eq > 0 ? arg.slice(0, eq) : arg;
    const kind = Object.hasOwn(spec.options, flag) ? spec.options[flag] : undefined;
    if (!kind) {
      log(`${arg.startsWith("-") ? `Unknown option ${flag}` : `Unexpected argument ${JSON.stringify(arg)}`} for dpdp-kit ${spec.name}.\n${hint}`);
      return 1;
    }
    if (kind === "switch") {
      if (eq > 0) {
        log(`${flag} doesn't take a value.\n${hint}`);
        return 1;
      }
      parsed.switches.add(flag);
      continue;
    }
    const value = eq > 0 ? arg.slice(eq + 1) : argv[i + 1];
    if (value === undefined || value === "" || (eq < 0 && value.startsWith("-"))) {
      log(`${flag} needs a value.\n${hint}`);
      return 1;
    }
    parsed.values[flag] = value;
    if (eq < 0) i++;
  }
  return parsed;
}

const CONFIG_HELP = "--config <file>          Config file (default: dpdp.config.ts / .mts / .js / .mjs)";

export const AUDIT_COMMAND: CommandSpec = {
  name: "audit",
  options: { "--config": "value", "--schema": "value", "--strict": "switch", "--format": "value" },
  usage: `Usage: dpdp-kit audit [--config <file>] [--schema <file>] [--strict] [--format text|github]

Checks your data map and purposes, and exits 1 on errors. With --schema, also compares the data map
with your Drizzle, Prisma, Mongoose or plain SQL schema: personal-looking columns missing from the
map, map entries that no longer exist, and erase settings a column can't take.

Options:
  ${CONFIG_HELP}
  --schema <file>          Drizzle schema file (Postgres, MySQL or SQLite), e.g. src/db/schema.ts (or a
                           folder of them), Prisma schema, e.g. prisma/schema.prisma (or a folder of
                           .prisma files), a file that exports Mongoose models, e.g. src/models.ts,
                           or plain SQL: a .sql file, or a folder of them run in name order, e.g.
                           supabase/migrations (CREATE TABLE and ALTER TABLE are read; functions,
                           policies and other statements are skipped). A folder with .sql files is
                           read as SQL, and code in it is never run; for Drizzle or Mongoose, point
                           at the schema file
  --strict                 Fail on warnings too
  --format text|github     github also prints GitHub Actions annotations, so problems show on the pull request
  -h, --help               Show this help
`,
};

export const SAFEGUARDS_COMMAND: CommandSpec = {
  name: "safeguards",
  options: { "--config": "value", "--strict": "switch" },
  usage: `Usage: dpdp-kit safeguards [--config <file>] [--strict]

Reports each security safeguard of Rule 6(1), (a) to (g): what your config records and what's missing.

Options:
  ${CONFIG_HELP}
  --strict                 Exit 1 when a safeguard is missing or partly recorded
  -h, --help               Show this help
`,
};

export const EVIDENCE_COMMAND: CommandSpec = {
  name: "evidence",
  options: { "--config": "value", "--static": "switch", "--format": "value", "--out": "value" },
  usage: `Usage: dpdp-kit evidence [--config <file>] [--static] [--format markdown|json] [--out <file>]

Writes the parts of the evidence report that come from the config: purposes, the data map,
processors and countries, Rule 6 safeguards, Rule 14 information, the audit and what needs
attention. For consent counts, requests, erasure, the access review and breaches, call
dpdp.evidence() in your app and pass it to formatEvidence(). Exits 1 when the audit has errors.

Options:
  ${CONFIG_HELP}
  --static                 The config-only report (the only one the command line can write)
  --format markdown|json   Markdown (the default) or JSON
  --out <file>             Write the report to a file instead of printing it
  -h, --help               Show this help
`,
};

/** The config file from `--config` or the default names, or undefined after logging why not. */
function configFile(explicit: string | undefined, cwd: string, log: (line: string) => void): string | undefined {
  const file = findConfig(cwd, explicit);
  if (file && existsSync(file)) return file;
  log(explicit ? `Config file not found: ${explicit}` : `No config found. Create one of: ${CONFIG_FILES.join(", ")}`);
  return undefined;
}

/** Run `dpdp-kit audit`. Returns the exit code: 1 when there are errors (or `--strict` and warnings). */
export async function runAudit(argv: readonly string[], cwd: string, log: (line: string) => void): Promise<number> {
  const args = parseArgs(argv, AUDIT_COMMAND, log);
  if (typeof args === "number") return args;
  const schemaFlag = args.values["--schema"];
  const strict = args.switches.has("--strict");
  const format = args.values["--format"] ?? "text";
  if (format !== "text" && format !== "github") {
    log(`Unknown --format ${JSON.stringify(format)}. Use "text" or "github".`);
    return 1;
  }
  const file = configFile(args.values["--config"], cwd, log);
  if (!file) return 1;
  const schemaFile = schemaFlag ? resolve(cwd, schemaFlag) : undefined;
  if (schemaFile && !existsSync(schemaFile)) {
    log(`Schema file not found: ${schemaFlag}`);
    return 1;
  }
  const config = await loadConfig(file);
  const issues = audit(config);
  if (schemaFile) issues.push(...checkSchema(config, await loadSchema(schemaFile, log)));
  if (format === "github" && issues.length > 0) {
    log(formatGithubAnnotations(issues, { config: file, schema: schemaFile }, process.env.GITHUB_WORKSPACE ?? cwd));
  }
  log(formatIssues(issues));
  const minor = currentMinor();
  const isNew = (i: Issue) => i.level === "warning" && i.since !== undefined && compareMinor(i.since, minor) >= 0;
  const grace = issues.filter(isNew);
  if (strict && grace.length > 0) {
    log(`${grace.length} warning(s) are from checks new in this version: they don't fail --strict until the next minor version.`);
  }
  const failing = issues.filter((i) => i.level === "error" || (strict && i.level === "warning" && !isNew(i)));
  return failing.length > 0 ? 1 : 0;
}

/** This package's minor version, e.g. `"0.5"`. Warnings with that `since` don't fail `--strict` yet. */
export function currentMinor(): string {
  const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
  return version.split(".").slice(0, 2).join(".");
}

function compareMinor(a: string, b: string): number {
  const [a0 = 0, a1 = 0] = a.split(".").map(Number);
  const [b0 = 0, b1 = 0] = b.split(".").map(Number);
  return a0 - b0 || a1 - b1;
}

/**
 * Run `dpdp-kit safeguards`: a Rule 6(1) report from the config. Returns 0, or with `--strict` 1
 * when a safeguard is missing or partly recorded.
 */
export async function runSafeguards(argv: readonly string[], cwd: string, log: (line: string) => void): Promise<number> {
  const args = parseArgs(argv, SAFEGUARDS_COMMAND, log);
  if (typeof args === "number") return args;
  const file = configFile(args.values["--config"], cwd, log);
  if (!file) return 1;
  const report = safeguardsReport(await loadConfig(file));
  log(formatSafeguards(report));
  const gaps = report.some((s) => s.status === "missing" || s.status === "partly");
  return args.switches.has("--strict") && gaps ? 1 : 0;
}

/**
 * Run `dpdp-kit evidence`: the parts of the evidence report that come from the config (data map,
 * processors, audit, Rule 6 safeguards, Rule 14 information), as Markdown or JSON. The records
 * (consent counts, requests, erasure, access review, breaches) need the app: `dpdp.evidence()`.
 */
export async function runEvidence(argv: readonly string[], cwd: string, log: (line: string) => void): Promise<number> {
  const args = parseArgs(argv, EVIDENCE_COMMAND, log);
  if (typeof args === "number") return args;
  const format = args.values["--format"] ?? "markdown";
  if (format !== "markdown" && format !== "json") {
    log(`Unknown --format ${JSON.stringify(format)}. Use "markdown" or "json".`);
    return 1;
  }
  const file = configFile(args.values["--config"], cwd, log);
  if (!file) return 1;
  const report = staticEvidence(await loadConfig(file));
  const text = format === "json" ? `${JSON.stringify(report, null, 2)}\n` : formatEvidence(report);
  const out = args.values["--out"];
  if (out) {
    writeFileSync(resolve(cwd, out), text);
    log(`Wrote ${out}. It covers the config only; call dpdp.evidence() in your app for the records too.`);
  } else log(text.trimEnd());
  return report.audit.some((i) => i.level === "error") ? 1 : 0;
}
