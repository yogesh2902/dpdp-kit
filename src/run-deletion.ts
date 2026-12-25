import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { checkDeletion, formatDeletionReport } from "./deletion-check.js";
import { detectSchema, SCHEMA_PLACES } from "./init.js";
import { type CommandSpec, formatGithubAnnotations, loadSchema, parseArgs } from "./run-audit.js";

export const DELETION_COMMAND: CommandSpec = {
  name: "check-deletion",
  options: { "--schema": "value", "--strict": "switch", "--format": "value" },
  usage: `Usage: dpdp-kit check-deletion [--schema <file>] [--strict] [--format text|github]

Shows what your database does when a person's account is deleted: foreign keys that make it fail,
personal data that stays behind, and other people's rows that go too. It needs no config, reads
only the schema, and changes nothing.

Without --schema it looks, in this order, for
  ${SCHEMA_PLACES}.

Options:
  --schema <file>   Drizzle schema file (Postgres, MySQL or SQLite) or a folder of them, Prisma schema
                    (schema.prisma or a folder of .prisma files), a file that exports Mongoose models,
                    or plain SQL (a .sql file, or a folder of them such as supabase/migrations)
  --strict          Exit 1 when there's a problem (✖). By default it only reports
  --format github   Also print GitHub Actions annotations: errors for problems with --strict, else warnings
  -h, --help        Show this help
`,
};

/** Run `dpdp-kit check-deletion`. Returns 0, or 1 when there's no schema, or with `--strict` when there's a problem. */
export async function runDeletionCheck(argv: readonly string[], cwd: string, log: (line: string) => void): Promise<number> {
  const args = parseArgs(argv, DELETION_COMMAND, log);
  if (typeof args === "number") return args;
  const format = args.values["--format"] ?? "text";
  if (format !== "text" && format !== "github") {
    log(`Unknown --format ${JSON.stringify(format)}. Use "text" or "github".`);
    return 1;
  }
  const strict = args.switches.has("--strict");
  const schemaPath = args.values["--schema"] ?? detectSchema(cwd);
  if (!schemaPath) {
    log(`No schema found. Looked for ${SCHEMA_PLACES}.\nPoint at yours with --schema.`);
    return 1;
  }
  if (!existsSync(resolve(cwd, schemaPath))) {
    log(`Schema file not found: ${schemaPath}`);
    return 1;
  }
  const schema = await loadSchema(resolve(cwd, schemaPath), log);
  const report = checkDeletion(schema);
  if (format === "github" && report.findings.length > 0) {
    // An error annotation means the check failed, so a run that only reports gives warnings.
    const issues = report.findings.map((f) => ({ level: strict ? f.level : ("warning" as const), path: f.path, message: `${f.path} ${f.message}` }));
    const file = resolve(cwd, schemaPath);
    log(formatGithubAnnotations(issues, { config: file }, process.env.GITHUB_WORKSPACE ?? cwd));
  }
  log(`Read ${schema.tables.length} table(s) from ${schemaPath}.\n\n${formatDeletionReport(report)}`);
  return strict && report.findings.some((f) => f.level === "error") ? 1 : 0;
}
