import { filesPathProblem, personalItems } from "./files.js";
import { CHILD_EXEMPTIONS, type DpdpConfig, indiaMidnight, LEGITIMATE_USES, type Retention, RULES_COMMENCE, RULES_PUBLISHED } from "./config.js";
import { type Duration, durationMs, isDuration } from "./duration.js";
import { isNoticeLanguage } from "./languages.js";
import { ENGLISH_WORDING, type NoticeWording, REQUIRED_PLACEHOLDERS } from "./notice.js";
import { guessPersonal } from "./personal.js";
import { REQUEST_TYPES } from "./records.js";

export type IssueLevel = "error" | "warning";

export interface Issue {
  level: IssueLevel;
  code:
    | "no-purposes"
    | "invalid-basis"
    | "invalid-retention"
    | "invalid-legitimate-use"
    | "legitimate-use-clause-missing"
    | "invalid-duration"
    | "unknown-purpose"
    | "field-without-purpose"
    | "table-without-fields"
    | "missing-subject-column"
    | "unused-purpose"
    | "minimum-retention-missing"
    | "minimum-retention-too-short"
    | "grievance-missing"
    | "contact-missing"
    | "fiduciary-missing"
    | "invalid-not-personal"
    // from checkSchema(), comparing the data map with the real database schema
    | "unknown-table"
    | "unknown-column"
    | "unmapped-personal-column"
    | "unmapped-linked-table"
  | "indirect-rows-block-erase"
    | "stale-not-personal"
    | "grievance-response-too-long"
    | "invalid-request-type"
    | "rights-how-missing"
    | "invalid-rights-verify"
    // Rule 6: security safeguards
    | "unprotected-high-risk-field"
    | "processor-contract-missing"
    | "security-measure-missing"
    | "access-log-retention-too-short"
    | "invalid-erase"
    | "invalid-files"
    | "overlapping-files"
    | "erase-not-null"
    | "erase-type-mismatch"
    // legal holds against the database's foreign keys
    | "held-rows-cascade"
    | "held-link-lost"
    | "held-rows-block-delete"
    // Section 16 and Rule 15: transfers outside India
    | "invalid-country"
    | "transfer-restricted"
    | "transfer-outside-india"
    | "processor-countries-missing"
    | "foreign-state-transfer"
    // Section 5 and Rule 3: notices, when config.notice is set
    | "notice-link-missing"
    | "notice-description-missing"
    | "notice-label-missing"
    | "notice-translation-incomplete"
    | "invalid-notice-language"
    // Rule 8(1)–(2) and the Third Schedule: inactivity erasure, when config.inactivity is set
    | "invalid-inactivity-class"
    | "inactivity-period-too-long"
    | "invalid-inactivity-start"
    | "inactivity-warning-too-short"
    | "inactivity-warning-too-long"
    | "inactivity-keep-empty"
    // Section 9 and the Fourth Schedule: children's data
    | "children-config-missing"
    | "child-tracking-undeclared"
    | "child-exemption-note-missing"
    | "child-legitimate-use"
    | "child-exemption-class-mismatch"
    | "invalid-child-exemption"
    | "invalid-tracking"
    | "adults-only-note-missing"
    | "erasure-link-lost"
    | "children-adults-only-conflict";
  /** Where in the config (`data.users.fields.phone`), or in the schema (`schema.users.phone`). */
  path: string;
  message: string;
  /**
   * The version that introduced this check, for warnings added after 0.4. `--strict` doesn't fail
   * on a warning in the minor version that introduced it, so upgrading doesn't break CI.
   */
  since?: string;
}

const ONE_YEAR_MS = durationMs("1y");

function checkRetention(retain: Retention, path: string, issues: Issue[]) {
  if (retain === "while-active" || isDuration(retain)) return;
  if (retain && typeof retain === "object" && "afterWithdrawal" in retain) {
    if (!isDuration(retain.afterWithdrawal)) {
      issues.push({
        level: "error",
        code: "invalid-duration",
        path: `${path}.afterWithdrawal`,
        message: `${JSON.stringify(retain.afterWithdrawal)} is not a duration. Use e.g. "0d", "30d", "1y".`,
      });
    }
    return;
  }
  issues.push({
    level: "error",
    code: "invalid-retention",
    path,
    message: `Retention must be "while-active", a duration like "1y", or { afterWithdrawal: "30d" }.`,
  });
}

function checkPurposeList(
  purposes: readonly string[] | undefined,
  known: Set<string>,
  used: Set<string>,
  path: string,
  issues: Issue[],
) {
  if (!purposes || purposes.length === 0) {
    issues.push({
      level: "error",
      code: "field-without-purpose",
      path: `${path}.purposes`,
      message: "List at least one purpose. Personal data with no purpose must not be collected.",
    });
    return;
  }
  for (const p of purposes) {
    used.add(p);
    if (!known.has(p)) {
      issues.push({
        level: "error",
        code: "unknown-purpose",
        path: `${path}.purposes`,
        message: `Unknown purpose ${JSON.stringify(p)}. Declare it under \`purposes\` or fix the spelling.`,
      });
    }
  }
}

/**
 * Check a config for mistakes. Errors mean the config can't be used; warnings are things a
 * reviewer should look at. This checks the config's own consistency, not legal compliance.
 */
export function audit(config: DpdpConfig<string>): Issue[] {
  const issues: Issue[] = [];
  const purposes = config.purposes ?? {};
  const known = new Set(Object.keys(purposes));
  const used = new Set<string>();

  if (!config.fiduciary?.name) {
    issues.push({
      level: "error",
      code: "fiduciary-missing",
      path: "fiduciary.name",
      message: "Name the Data Fiduciary (your organisation). It appears on every notice.",
    });
  }
  if (!config.fiduciary?.grievanceUrl) {
    issues.push({
      level: "warning",
      code: "grievance-missing",
      path: "fiduciary.grievanceUrl",
      message:
        "Add where people can raise a grievance. Section 8(10) requires a grievance mechanism, and Section 5(1)(ii) requires the notice to say how to use it.",
    });
  }

  if (!config.fiduciary?.dpo) {
    issues.push({
      level: "warning",
      code: "contact-missing",
      path: "fiduciary.dpo",
      message:
        "Add your Data Protection Officer, or a person who can answer questions about personal data, with their business contact. Section 8(9) requires publishing it, and Rule 7(1)(e) requires it in every breach notice.",
    });
  }

  if (known.size === 0) {
    issues.push({ level: "error", code: "no-purposes", path: "purposes", message: "Declare at least one purpose." });
  }

  for (const [name, def] of Object.entries(purposes)) {
    const path = `purposes.${name}`;
    if (def.basis !== "consent" && def.basis !== "legitimate-use") {
      issues.push({
        level: "error",
        code: "invalid-basis",
        path: `${path}.basis`,
        message: `Basis must be "consent" or "legitimate-use".`,
      });
    }
    checkRetention(def.retain, `${path}.retain`, issues);
    if (def.basis === "legitimate-use" && typeof def.retain === "object") {
      issues.push({
        level: "error",
        code: "invalid-retention",
        path: `${path}.retain`,
        message:
          "afterWithdrawal only applies to consent purposes (Section 6(4)). Use \"while-active\" or a duration for a legitimate use.",
      });
    }
    if (def.legitimateUse !== undefined) {
      if (def.basis !== "legitimate-use") {
        issues.push({
          level: "error",
          code: "invalid-legitimate-use",
          path: `${path}.legitimateUse`,
          message: "legitimateUse only applies to legitimate-use purposes. Remove it, or set basis: \"legitimate-use\".",
        });
      } else if (!LEGITIMATE_USES.includes(def.legitimateUse)) {
        issues.push({
          level: "error",
          code: "invalid-legitimate-use",
          path: `${path}.legitimateUse`,
          message: `legitimateUse must be one of ${LEGITIMATE_USES.join(", ")}: the clause of Section 7 this use relies on.`,
        });
      }
    } else if (def.basis === "legitimate-use") {
      issues.push({
        level: "warning",
        code: "legitimate-use-clause-missing",
        path: `${path}.legitimateUse`,
        message:
          'Say which clause of Section 7 this use relies on, e.g. legitimateUse: "7(a)" for data the person gave voluntarily for this purpose (they can then object), or "7(i)" for employment. Processing without consent needs one of them.',
        since: "0.5",
      });
    }
  }

  for (const [key, table] of Object.entries(config.data ?? {})) {
    const path = `data.${key}`;
    if (!table.subject) {
      issues.push({
        level: "error",
        code: "missing-subject-column",
        path: `${path}.subject`,
        message: "Name the column that holds the person's id, so their rows can be found.",
      });
    }
    const fields = Object.entries(table.fields ?? {});
    if (fields.length === 0) {
      issues.push({
        level: "warning",
        code: "table-without-fields",
        path: `${path}.fields`,
        message: "No personal fields listed. Remove the table from the map, or list its fields.",
      });
    }
    for (const [field, def] of fields) {
      checkPurposeList(def.purposes, known, used, `${path}.fields.${field}`, issues);
    }
    if (table.erase !== undefined && table.erase !== "fields" && table.erase !== "rows") {
      issues.push({
        level: "error",
        code: "invalid-erase",
        path: `${path}.erase`,
        message: `${JSON.stringify(table.erase)} isn't a table setting. Use "rows" to delete the person's rows, or "fields" (the default) to erase fields and keep the rows. "redact" and { value } go on a field.`,
      });
    }
    if (table.legalHold && !isDuration(table.legalHold.keep)) {
      issues.push({
        level: "error",
        code: "invalid-duration",
        path: `${path}.legalHold.keep`,
        message: `${JSON.stringify(table.legalHold.keep)} is not a duration. Use e.g. "8y".`,
      });
    }
  }

  checkFiles(config, known, used, issues);

  for (const [name, processor] of Object.entries(config.processors ?? {})) {
    checkPurposeList(processor.purposes, known, used, `processors.${name}`, issues);
  }

  for (const name of known) {
    if (!used.has(name)) {
      issues.push({
        level: "warning",
        code: "unused-purpose",
        path: `purposes.${name}`,
        message: "No field or processor uses this purpose. Remove it, or map the data it covers.",
      });
    }
  }

  for (const entry of config.notPersonal ?? []) {
    if (!/^[^.\s]+(\.[^.\s]+)*\.([^.\s]+|\*)$/.test(entry)) {
      issues.push({
        level: "error",
        code: "invalid-not-personal",
        path: "notPersonal",
        message: `${JSON.stringify(entry)} should be "table.column" or "table.*".`,
      });
    }
  }

  const within = config.rights?.responseWithin;
  if (within !== undefined) {
    const entries: [string, unknown][] =
      typeof within === "string" ? [["", within]] : Object.entries(within as Record<string, unknown>);
    for (const [type, value] of entries) {
      const path = type ? `rights.responseWithin.${type}` : "rights.responseWithin";
      if (type && !(REQUEST_TYPES as readonly string[]).includes(type)) {
        issues.push({
          level: "error",
          code: "invalid-request-type",
          path,
          message: `Unknown request type. Use one of: ${REQUEST_TYPES.join(", ")}.`,
        });
      } else if (!isDuration(value)) {
        issues.push({ level: "error", code: "invalid-duration", path, message: `${JSON.stringify(value)} is not a duration. Use e.g. "30d".` });
      } else if ((type === "" || type === "grievance") && durationMs(value) > durationMs("90d")) {
        issues.push({
          level: "error",
          code: "grievance-response-too-long",
          path,
          message: 'Rule 14(3) of the DPDP Rules requires answering grievances within ninety days. Use at most "90d".',
        });
      }
    }
  }
  const verify = config.rights?.verify;
  if (verify !== undefined && verify !== "required" && verify !== "optional") {
    issues.push({ level: "error", code: "invalid-rights-verify", path: "rights.verify", message: 'Use "required" or "optional".' });
  }
  if (!config.rights?.how?.trim()) {
    issues.push({
      level: "warning",
      code: "rights-how-missing",
      path: "rights.how",
      message: 'Rule 14(1)(a) requires publishing how people make a request. Say it in a sentence, e.g. how: "In the app: Settings → Privacy, or email privacy@example.in".',
      since: "0.5",
    });
  }

  const minimum = config.minimumRetention;
  if (minimum === undefined) {
    issues.push({
      level: "warning",
      code: "minimum-retention-missing",
      path: "minimumRetention",
      message:
        'Set minimumRetention. Rule 8(3) of the DPDP Rules requires keeping personal data, traffic data and logs of each processing for at least one year from the processing ("1y").',
    });
  } else if (!isDuration(minimum)) {
    issues.push({
      level: "error",
      code: "invalid-duration",
      path: "minimumRetention",
      message: `${JSON.stringify(minimum)} is not a duration. Use e.g. "1y".`,
    });
  } else if (durationMs(minimum) < ONE_YEAR_MS) {
    issues.push({
      level: "error",
      code: "minimum-retention-too-short",
      path: "minimumRetention",
      message:
        'Rule 8(3) of the DPDP Rules requires keeping personal data, traffic data and logs of each processing for at least one year. Use at least "1y".',
    });
  }

  checkSecurity(config, issues);
  checkErase(config, issues);
  checkTransfers(config, issues);
  checkNotice(config, issues);
  checkInactivity(config, issues);
  checkChildren(config, issues);

  return issues;
}

/** Field names that say a person's age: dates of birth and ages. */
const AGE_MATCHES = new Set(["date of birth", "birth date", "birthdate", "birthday", "dob", "age"]);
/** Field names of advertising identifiers. */
const AD_ID_MATCHES = new Set(["advertising id", "gaid", "idfa"]);
const TRACKING = ["tracking", "behavioural-monitoring", "targeted-advertising"];
const PART_A = ["A1", "A2", "A3", "A4", "A5"];

/** Section 9, Rules 10 to 12 and the Fourth Schedule. */
function checkChildren(config: DpdpConfig<string>, issues: Issue[]) {
  const children = config.children as { partA?: unknown } | undefined;
  const adultsOnly = config.adultsOnly as { note?: unknown } | undefined;
  const fields = Object.entries(config.data ?? {}).flatMap(([key, table]) => Object.entries(table.fields ?? {}).map(([field, def]) => ({ key, field, def })));

  if (adultsOnly !== undefined) {
    if (children) {
      issues.push({
        level: "error",
        code: "children-adults-only-conflict",
        path: "adultsOnly",
        message: "children turns on guardian consent for the children who use your service, and adultsOnly says you refuse them. Keep children if children can use the service, adultsOnly if they can't.",
      });
    }
    if (!adultsOnly || typeof adultsOnly.note !== "string" || !adultsOnly.note.trim()) {
      issues.push({
        level: "error",
        code: "adults-only-note-missing",
        path: "adultsOnly.note",
        message: 'Say in a sentence how you refuse anyone under 18, e.g. "Date of birth asked at sign-up; anyone under 18 can\'t create an account". The evidence report shows it.',
      });
    }
  } else if (!children) {
    const signal = fields.find((f) => f.def.childSignal || AGE_MATCHES.has(guessPersonal(f.field)?.matched ?? ""));
    if (signal) {
      issues.push({
        level: "warning",
        code: "children-config-missing",
        path: "children",
        message: `data.${signal.key}.fields.${signal.field} can tell you a person is under 18. Section 9 requires a parent's verifiable consent before processing a child's data, and bars tracking and targeted advertising directed at children. Add children: {} to the config, and mark purposes that track with tracking. If your service refuses anyone under 18, say how with adultsOnly: { note } instead.`,
        since: "0.7",
      });
    }
  } else if (children.partA !== undefined && !PART_A.includes(children.partA as string)) {
    issues.push({ level: "error", code: "invalid-child-exemption", path: "children.partA", message: `partA must be one of ${PART_A.join(", ")}: your class in Part A of the Fourth Schedule.` });
  }

  for (const [name, def] of Object.entries(config.purposes ?? {})) {
    const path = `purposes.${name}`;
    const tracking = def.tracking as unknown;
    if (tracking !== undefined && tracking !== false && !TRACKING.includes(tracking as string)) {
      issues.push({ level: "error", code: "invalid-tracking", path: `${path}.tracking`, message: `tracking must be false or one of ${TRACKING.join(", ")}.` });
    }
    const exempt = def.childExempt as { item?: unknown; note?: unknown } | undefined;
    if (exempt !== undefined) {
      const item = exempt?.item as string;
      if (!exempt || typeof item !== "string" || !Object.hasOwn(CHILD_EXEMPTIONS, item)) {
        issues.push({
          level: "error",
          code: "invalid-child-exemption",
          path: `${path}.childExempt.item`,
          message: `item must be an item of the Fourth Schedule: A1 to A5 (classes of Data Fiduciary) or B1 to B6 (purposes).`,
        });
      } else {
        if (PART_A.includes(item) && children?.partA !== item) {
          issues.push({
            level: "error",
            code: "child-exemption-class-mismatch",
            path: `${path}.childExempt.item`,
            message: `${item} exempts a class of Data Fiduciary: ${CHILD_EXEMPTIONS[item as "A1"]}. Use it only if you are one, and say so with children: { partA: "${item}" }.`,
          });
        }
        if (typeof exempt.note !== "string" || !exempt.note.trim()) {
          issues.push({
            level: "warning",
            code: "child-exemption-note-missing",
            path: `${path}.childExempt.note`,
            message: `The Fourth Schedule exempts ${item} only "to the extent necessary". Say in a sentence how you limit the processing, e.g. "Location only during the school run, kept 24 hours".`,
            since: "0.7",
          });
        }
      }
    }
    if (!children || exempt !== undefined) continue;
    if (tracking === undefined) {
      const tracked = fields.find(
        (f) => f.def.purposes?.includes(name) && (f.def.category === "behavioural" || AD_ID_MATCHES.has(guessPersonal(f.field)?.matched ?? "")),
      );
      if (tracked) {
        issues.push({
          level: "warning",
          code: "child-tracking-undeclared",
          path: `${path}.tracking`,
          message: `${name} holds data.${tracked.key}.fields.${tracked.field}, which looks like behavioural data or an advertising identifier. Section 9(3) bars tracking, behavioural monitoring and targeted advertising directed at children: set tracking to what this purpose does, or false if it does none of them.`,
          since: "0.7",
        });
      }
    }
    if (def.basis === "legitimate-use") {
      issues.push({
        level: "warning",
        code: "child-legitimate-use",
        path: path,
        message: `dpdp-kit doesn't ask a parent's consent for a legitimate use, but Section 9(1) asks for it "before processing any personal data of a child". If ${name} can apply to children, check that a Fourth Schedule item covers it (then set childExempt), or make it a consent purpose.`,
        since: "0.7",
      });
    }
  }
}

/** Files in object storage: erasing deletes a whole folder, so it must hold one person's files for one entry. */
function checkFiles(config: DpdpConfig<string>, known: Set<string>, used: Set<string>, issues: Issue[]) {
  const entries = Object.entries(config.files ?? {});
  for (const [key, def] of entries) {
    const path = `files.${key}`;
    if (typeof def.bucket !== "string" || !def.bucket.trim()) {
      issues.push({ level: "error", code: "invalid-files", path: `${path}.bucket`, message: "Name the bucket the files are in." });
    }
    const problem = filesPathProblem(def.path);
    if (problem) {
      issues.push({ level: "error", code: "invalid-files", path: `${path}.path`, message: `The path ${problem}. Use e.g. "{subjectId}/" or "users/{subjectId}/receipts/".` });
    }
    checkPurposeList(def.purposes, known, used, path, issues);
    if (def.legalHold && !isDuration(def.legalHold.keep)) {
      issues.push({ level: "error", code: "invalid-duration", path: `${path}.legalHold.keep`, message: `${JSON.stringify(def.legalHold.keep)} is not a duration. Use e.g. "8y".` });
    }
    const outer = entries.find(([other, o], i) => other !== key && o.bucket === def.bucket && def.path?.startsWith(o.path) && (o.path !== def.path || i < entries.findIndex(([k]) => k === key)));
    if (outer && !problem) {
      issues.push({
        level: "error",
        code: "overlapping-files",
        path: `${path}.path`,
        message: `This folder is inside files.${outer[0]} (${JSON.stringify(outer[1].path)}), so erasing those files would delete these too. Give each entry its own folder, or make them one entry.`,
      });
    }
  }
}

/** Each field's `erase` setting must be "null", "redact" or { value }. */
function checkErase(config: DpdpConfig<string>, issues: Issue[]) {
  for (const [key, table] of Object.entries(config.data ?? {})) {
    for (const [field, def] of Object.entries(table.fields ?? {})) {
      const erase = def.erase as unknown;
      if (erase === undefined || erase === "null" || erase === "redact") continue;
      if (erase && typeof erase === "object" && "value" in erase) {
        const value = (erase as { value: unknown }).value;
        if (value === null || ["string", "number", "boolean", "function"].includes(typeof value)) continue;
      }
      issues.push({
        level: "error",
        code: "invalid-erase",
        path: `data.${key}.fields.${field}.erase`,
        message: 'erase must be "null", "redact", or { value } with a string, number, boolean, null, or a function returning one.',
      });
    }
  }
}

/**
 * Identifiers whose exposure does the most harm: government ids and bank or card numbers.
 * UPI ids (`upi`, `vpa`) are financial data but not here: a UPI id is a payment address people
 * share so they can be paid, and moving money from it needs the holder's UPI PIN on their own
 * device. Exposing one is closer to exposing a phone number than a card number.
 */
const HIGH_RISK_MATCHES = new Set([
  "aadhaar",
  "aadhar",
  "uidai",
  "pan",
  "passport",
  "voter id",
  "epic",
  "driving licence",
  "driving license",
  "abha",
  "account number",
  "bank account",
  "card number",
  "iban",
]);
const HIGH_RISK_CATEGORIES = new Set(["health", "biometric"]);

/** Whether a field holds high-risk data, judging by its declared category and its name. */
export function isHighRisk(field: string, category: string): boolean {
  if (HIGH_RISK_CATEGORIES.has(category)) return true;
  const guess = guessPersonal(field);
  return guess !== undefined && guess.confidence === "strong" && (HIGH_RISK_MATCHES.has(guess.matched) || HIGH_RISK_CATEGORIES.has(guess.category));
}

const SECURITY_MEASURES = [
  ["accessControl", "(b)", "how access to your computer resources is controlled (for example SSO and least-privilege roles)"],
  ["backups", "(d)", "how processing continues after a compromise or loss of data (for example tested backups)"],
  ["measures", "(g)", "the technical and organisational measures that make the safeguards work (for example training and access reviews)"],
] as const;

/** Rule 6(1): reasonable security safeguards. */
function checkSecurity(config: DpdpConfig<string>, issues: Issue[]) {
  for (const { name, def, path } of personalItems(config)) {
    if (!def.protect && isHighRisk(name, def.category)) {
      issues.push({
        level: "warning",
        code: "unprotected-high-risk-field",
        path: `${path}.protect`,
        message: `${name} looks like high-risk personal data. Rule 6(1)(a) lists encryption, obfuscation, masking and virtual tokens as safeguards: store it protected (see dpdp-kit/protect) and say how with protect: "encrypted" | "tokenised" | "masked" | "hashed".`,
      });
    }
  }

  for (const [name, def] of Object.entries(config.processors ?? {})) {
    if (!def.contract) {
      issues.push({
        level: "warning",
        code: "processor-contract-missing",
        path: `processors.${name}.contract`,
        message: `Rule 6(1)(f) requires a provision for reasonable security safeguards in your contract with each Data Processor. Record where it is, e.g. contract: "DPA signed 2026-03-01, clause 7".`,
      });
    }
  }

  for (const [key, clause, what] of SECURITY_MEASURES) {
    if (!config.security?.[key]) {
      issues.push({
        level: "warning",
        code: "security-measure-missing",
        path: `security.${key}`,
        message: `Rule 6(1)${clause} requires ${what}. Describe what you do in a sentence, as evidence.`,
      });
    }
  }

  const keep = config.security?.accessLogRetention;
  if (keep !== undefined && !isDuration(keep)) {
    issues.push({
      level: "error",
      code: "invalid-duration",
      path: "security.accessLogRetention",
      message: `${JSON.stringify(keep)} is not a duration. Use e.g. "1y".`,
    });
  } else if (keep !== undefined && durationMs(keep) < ONE_YEAR_MS) {
    issues.push({
      level: "error",
      code: "access-log-retention-too-short",
      path: "security.accessLogRetention",
      message: 'Rule 6(1)(e) of the DPDP Rules requires keeping access logs for one year to detect and investigate unauthorised access. Use at least "1y".',
    });
  }
}

export function hasErrors(issues: readonly Issue[]): boolean {
  return issues.some((i) => i.level === "error");
}

const COUNTRY = /^[A-Z]{2}$/;

/** Section 16 and Rule 15: where each processor handles the data, against the restrictions you list. */
function checkTransfers(config: DpdpConfig<string>, issues: Issue[]) {
  const badCountry = (value: unknown, path: string) => {
    if (typeof value === "string" && COUNTRY.test(value)) return false;
    issues.push({
      level: "error",
      code: "invalid-country",
      path,
      message: `${JSON.stringify(value)} is not a country code. Use ISO 3166-1 alpha-2 in capitals, e.g. "IN", "US", "SG".`,
    });
    return true;
  };
  const restricted = new Set<string>();
  (config.transfers?.restricted ?? []).forEach((c, i) => {
    if (!badCountry(c, `transfers.restricted.${i}`)) restricted.add(c);
  });
  const keepInIndia = new Set<string>(config.transfers?.keepInIndia ?? []);
  for (const p of keepInIndia) {
    if (!config.purposes[p]) {
      issues.push({ level: "error", code: "unknown-purpose", path: "transfers.keepInIndia", message: `Unknown purpose ${JSON.stringify(p)}.` });
    }
  }

  for (const [name, def] of Object.entries(config.processors ?? {})) {
    const path = `processors.${name}.countries`;
    if (def.foreignState) {
      issues.push({
        level: "warning",
        code: "foreign-state-transfer",
        path: `processors.${name}.foreignState`,
        message: `Rule 15 lets the Central Government set requirements, by general or special order, for making personal data available to a foreign State or an entity it controls. Check for any order that applies before sharing data with ${name}.`,
        since: "0.5",
      });
    }
    if (def.countries === undefined || def.countries.length === 0) {
      issues.push({
        level: "warning",
        code: "processor-countries-missing",
        path,
        message: `Say where ${name} handles the data, e.g. countries: ["IN"] or ["IN", "US"]. Section 16 lets the Central Government restrict transfers to countries it notifies, so you need to know.`,
        since: "0.5",
      });
      continue;
    }
    const countries = def.countries.filter((c, i) => !badCountry(c, `${path}.${i}`));
    for (const c of countries.filter((c) => restricted.has(c))) {
      issues.push({
        level: "error",
        code: "transfer-restricted",
        path,
        message: `${name} handles data in ${c}, which transfers.restricted lists as a country transfers are restricted to under Section 16(1). Stop the transfer or move the processing.`,
      });
    }
    const local = def.purposes.filter((p) => keepInIndia.has(p));
    const abroad = countries.filter((c) => c !== "IN");
    if (local.length > 0 && abroad.length > 0) {
      issues.push({
        level: "error",
        code: "transfer-outside-india",
        path,
        message: `${name} handles data for ${local.join(", ")}, which transfers.keepInIndia says must stay in India, in ${abroad.join(", ")}.`,
      });
    }
  }
}

/** Section 5 and Rule 3: only when the config builds notices (`notice`). */
function checkNotice(config: DpdpConfig<string>, issues: Issue[]) {
  const notice = config.notice;
  if (!notice) return;
  const links = (notice.links ?? {}) as unknown as Partial<Record<string, unknown>>;
  for (const [key, what] of [
    ["website", "the link to your website or app (Rule 3(c))"],
    ["withdraw", "where to withdraw consent, as easily as it was given (Rule 3(c)(i))"],
    ["rights", "where to exercise rights under the Act (Rule 3(c)(ii))"],
  ] as const) {
    if (typeof links[key] !== "string" || (links[key] as string).trim() === "") {
      issues.push({ level: "error", code: "notice-link-missing", path: `notice.links.${key}`, message: `The notice must give ${what}: a URL, or a short description such as "Settings → Privacy in the app".` });
    }
  }

  const consentPurposes = Object.entries(config.purposes).filter(([, d]) => d.basis === "consent").map(([p]) => p);
  const noticeFields = personalItems(config)
    .filter(({ def }) => def.purposes?.some((p) => consentPurposes.includes(p)))
    .map(({ key, path, def }) => ({ key, path, label: def.label }));
  for (const p of consentPurposes) {
    if (!config.purposes[p]?.description?.trim()) {
      issues.push({
        level: "error",
        code: "notice-description-missing",
        path: `purposes.${p}.description`,
        message: `The notice must state each purpose and what it provides (Rule 3(b)(ii)), e.g. "Offers and order updates by SMS".`,
      });
    }
  }
  for (const f of noticeFields.filter((f) => !f.label)) {
    issues.push({
      level: "warning",
      code: "notice-label-missing",
      path: `${f.path}.label`,
      message: `The notice lists each item of data (Rule 3(b)(i)). Without a label it shows the field name made readable; set label to what people would call it, e.g. "Mobile number".`,
    });
  }

  for (const [language, t] of Object.entries(notice.translations ?? {})) {
    const path = `notice.translations.${language}`;
    if (!isNoticeLanguage(language) || language === "en") {
      issues.push({
        level: "error",
        code: "invalid-notice-language",
        path,
        message: language === "en" ? "English is built in: remove this translation." : `${JSON.stringify(language)} is not English or a language of the Eighth Schedule. Use codes such as "hi", "ta", "bn".`,
      });
      continue;
    }
    const incomplete = (where: string, message: string) => issues.push({ level: "error", code: "notice-translation-incomplete", path: `${path}.${where}`, message });
    if (!t) continue;
    for (const p of consentPurposes) {
      if (!t.purposes?.[p]?.trim()) incomplete(`purposes.${p}`, `Describe purpose ${p} in this language.`);
    }
    for (const f of noticeFields) {
      if (!t.fields?.[f.key]?.trim()) incomplete(`fields.${f.key}`, `Give the label for ${f.key} in this language.`);
    }
    for (const key of Object.keys(ENGLISH_WORDING) as Array<keyof NoticeWording>) {
      const text = t.wording?.[key];
      const needs = REQUIRED_PLACEHOLDERS[key];
      if (typeof text !== "string" || text.trim() === "") incomplete(`wording.${key}`, `Translate this sentence: ${JSON.stringify(ENGLISH_WORDING[key])}.`);
      else if (needs && !text.includes(needs)) incomplete(`wording.${key}`, `Keep ${needs} in this sentence, so the notice still shows it.`);
    }
  }
}

const INACTIVITY_CLASSES: Record<string, string> = {
  "e-commerce": "an e-commerce entity with at least two crore registered users in India",
  "online-gaming": "an online gaming intermediary with at least fifty lakh registered users in India",
  "social-media": "a social media intermediary with at least two crore registered users in India",
};

/** Rule 8(1)–(2) and the Third Schedule: only when the config sets `inactivity`. */
function checkInactivity(config: DpdpConfig<string>, issues: Issue[]) {
  const inactivity = config.inactivity;
  if (!inactivity) return;
  const what = INACTIVITY_CLASSES[inactivity.class as string];
  if (!what) {
    issues.push({
      level: "error",
      code: "invalid-inactivity-class",
      path: "inactivity.class",
      message: `Use "e-commerce", "online-gaming" or "social-media": the classes of the Third Schedule, counted by registered users in India. Which one applies is your own declaration.`,
    });
  }
  const duration = (value: unknown, name: string, fallback: string): number | undefined => {
    if (value === undefined) return durationMs(fallback as Duration);
    if (isDuration(value)) return durationMs(value);
    issues.push({ level: "error", code: "invalid-duration", path: `inactivity.${name}`, message: `${JSON.stringify(value)} is not a duration. Use e.g. "${fallback}".` });
    return undefined;
  };
  const after = duration(inactivity.after, "after", "3y");
  const warnBefore = duration(inactivity.warnBefore, "warnBefore", "7d");
  if (after !== undefined && after > durationMs("3y")) {
    issues.push({
      level: "error",
      code: "inactivity-period-too-long",
      path: "inactivity.after",
      message: `The Third Schedule sets three years from when the person last approached you, or from 13 May 2027 if later. Use "3y" or less.`,
    });
  }
  if (inactivity.countFrom !== undefined) {
    const from = typeof inactivity.countFrom === "string" ? indiaMidnight(inactivity.countFrom) : Number.NaN;
    if (Number.isNaN(from) || from < indiaMidnight(RULES_PUBLISHED) || from > indiaMidnight(RULES_COMMENCE)) {
      issues.push({
        level: "error",
        code: "invalid-inactivity-start",
        path: "inactivity.countFrom",
        message: `${JSON.stringify(inactivity.countFrom)} isn't a day the Third Schedule can count from. Use "${RULES_COMMENCE}" (Rule 8 in force, the default) or "${RULES_PUBLISHED}" (the Rules published), or a "YYYY-MM-DD" day between them.`,
      });
    }
  }
  if (warnBefore !== undefined && warnBefore < durationMs("48h")) {
    issues.push({
      level: "error",
      code: "inactivity-warning-too-short",
      path: "inactivity.warnBefore",
      message: `Rule 8(2) requires telling the person at least 48 hours before their data is erased. Use "48h" or more; the default is "7d".`,
    });
  } else if (warnBefore !== undefined && after !== undefined && warnBefore >= after) {
    issues.push({
      level: "error",
      code: "inactivity-warning-too-long",
      path: "inactivity.warnBefore",
      message: `The warning must come after the person's last activity: make warnBefore shorter than after.`,
    });
  }
  const keep: readonly string[] = Array.isArray(inactivity.keep) ? inactivity.keep : [];
  for (const p of keep) {
    if (!config.purposes[p]) {
      issues.push({ level: "error", code: "unknown-purpose", path: "inactivity.keep", message: `Unknown purpose ${JSON.stringify(p)}. Declare it under \`purposes\` or fix the spelling.` });
    }
  }
  if (keep.length === 0) {
    issues.push({
      level: "warning",
      code: "inactivity-keep-empty",
      path: "inactivity.keep",
      message: `Nothing is kept, so a person who comes back after three years can't sign in to their account. The Third Schedule lets you keep what they need to access their account and any virtual token you issued (a wallet balance, a gift card): list those purposes in keep. You declared ${what ?? "a class of the Third Schedule"}; that is your own declaration.`,
      since: "0.7",
    });
  }
}
