// The evidence report: what the config declares and what the records show, in one document for
// an auditor, a lawyer or the Data Protection Board. It describes practice; it doesn't certify it.
import type { AccessFinding, AccessFindingKind } from "./access.js";
import { audit, type Issue } from "./audit.js";
import type { BreachStatus } from "./breach.js";
import { CHILD_EXEMPTIONS, type DpdpConfig, type FiduciaryDef, type LegalHold, type Retention } from "./config.js";
import type { InactivityEvidence } from "./inactivity.js";
import type { NoticeKind } from "./notice.js";
import type { NoticeLanguage } from "./languages.js";
import type { RequestStatus, RequestType, RightsRequest } from "./records.js";
import { type RightsInfo, rightsInfo } from "./rights.js";
import { type Safeguard, safeguardsReport } from "./safeguards.js";
import type { ConsentStats, TaskCounts } from "./stats.js";
import type { AgeBasisCount } from "./subjects.js";

/** Children's data (Section 9): what the config declares and, with records, how many people are which. */
export interface ChildrenEvidence {
  partA?: string;
  /** Purposes exempt under the Fourth Schedule, and how they're limited. */
  exemptions: Array<{ purpose: string; item: string; description: string; note?: string }>;
  /** Purposes refused for children (Section 9(3)). */
  barred: Array<{ purpose: string; tracking: string }>;
  people?:
    | {
        adult: number;
        child: number;
        guardedAdult: number;
        unknown: number;
        /** Adults whose only basis is their own word. */
        selfDeclaredAdults: number;
        bases: AgeBasisCount[];
        /** Linked guardians whose latest check succeeded, by method. */
        verifiedGuardians: Record<string, number>;
      }
    | Unavailable;
  /** What dpdp-kit can't check, for a person to review. */
  checklist: string[];
}

/** Section 9(2) can't be checked in code: it stays on the checklist. */
export const CHILDREN_CHECKLIST = [
  "Section 9(2): no processing likely to have a detrimental effect on a child's well-being. Review each purpose children can reach, and record the review.",
  "Rule 10: the check shows the person is an identifiable adult. It doesn't show they are the child's parent; keep how you decide that in your own process.",
];

/** A service for adults only (`config.adultsOnly`): how it refuses children, and what to review. */
export interface AdultsOnlyEvidence {
  note: string;
  /** What dpdp-kit can't check, for a person to review. */
  checklist: string[];
}

export const ADULTS_ONLY_CHECKLIST = [
  "Section 9: dpdp-kit doesn't check ages. Test that sign-up refuses everyone under 18 (Section 2(f)), including on every app and platform where people can sign up.",
  "Fourth Schedule, item B6 (Rule 12): processing to confirm that a person isn't a child is exempt from Section 9(1) and 9(3) only to the extent necessary. Check that what a refused person entered, such as their date of birth, isn't kept or used for anything else.",
];

/** A part of the report the store couldn't provide, and why. */
export interface Unavailable {
  unavailable: string;
}
export const isUnavailable = (v: unknown): v is Unavailable => typeof v === "object" && v !== null && "unavailable" in v;

export interface RequestStats {
  /** Requests opened in the period, by type. */
  opened: Partial<Record<RequestType, number>>;
  /** Requests answered (resolved or rejected) in the period. */
  closed: number;
  /** Of those, answered after their due date. */
  closedLate: number;
  /** All requests by status, now. */
  byStatus: Partial<Record<RequestStatus, number>>;
  /** Open requests past their due date, now. */
  overdue: number;
}

export interface EvidenceReport {
  generatedAt: string;
  /** For the records; absent in a report built from the config alone. */
  period?: { from: string; to: string };
  fiduciary: FiduciaryDef;
  purposes: Array<{ purpose: string; basis: string; legitimateUse?: string; description?: string; retain: string }>;
  data: Array<{
    key: string;
    table: string;
    fields: Array<{ field: string; category: string; purposes: string[]; protect?: string }>;
    /** The person's rows are deleted when no purpose is left. */
    erase?: "rows";
    legalHold?: LegalHold;
  }>;
  /** Files in object storage. Only with `config.files`. */
  files?: Array<{ key: string; bucket: string; path: string; category: string; purposes: string[]; protect?: string; legalHold?: { reason: string; keep: string } }>;
  processors: Array<{ name: string; purposes: string[]; contract?: string; countries?: string[]; foreignState?: boolean }>;
  minimumRetention?: string;
  audit: Issue[];
  safeguards: Safeguard[];
  rights: RightsInfo;
  notices?: Array<{ version: string; language: NoticeLanguage; kind: NoticeKind; firstShownAt: string; purposes: number }> | Unavailable;
  consent?: ConsentStats | Unavailable;
  requests?: RequestStats | Unavailable;
  erasure?: TaskCounts | Unavailable;
  access?: { scanned: number; findings: Partial<Record<AccessFindingKind, number>>; examples: AccessFinding[] } | Unavailable;
  breaches?: BreachStatus[] | Unavailable;
  /** With `config.inactivity`: warnings and erasure after inactivity (Rule 8(1)–(2)). */
  inactivity?: InactivityEvidence;
  /** With `config.children`. */
  children?: ChildrenEvidence;
  /** With `config.adultsOnly`. */
  adultsOnly?: AdultsOnlyEvidence;
  /** What needs attention, in plain words. Empty when nothing does. */
  gaps: string[];
}

export function describeRetention(retain: Retention): string {
  if (typeof retain === "string") return retain === "while-active" ? "while the purpose is active" : `${retain} after collection`;
  return retain.afterWithdrawal === "0d" ? "until consent is withdrawn" : `${retain.afterWithdrawal} after consent is withdrawn`;
}

/** The parts of the report that come from the config alone: no database needed. */
export function staticEvidence(config: DpdpConfig<string>, generatedAt = new Date().toISOString()): EvidenceReport {
  const report: EvidenceReport = {
    generatedAt,
    fiduciary: { ...config.fiduciary },
    purposes: Object.entries(config.purposes).map(([purpose, d]) => ({
      purpose,
      basis: d.basis,
      ...(d.legitimateUse ? { legitimateUse: d.legitimateUse } : {}),
      ...(d.description ? { description: d.description } : {}),
      retain: describeRetention(d.retain),
    })),
    data: Object.entries(config.data).map(([key, t]) => ({
      key,
      table: t.table,
      fields: Object.entries(t.fields).map(([field, f]) => ({ field, category: f.category, purposes: [...f.purposes], ...(f.protect ? { protect: f.protect } : {}) })),
      ...(t.erase === "rows" && !t.legalHold ? { erase: "rows" as const } : {}),
      ...(t.legalHold ? { legalHold: { ...t.legalHold } } : {}),
    })),
    ...(Object.keys(config.files ?? {}).length > 0
      ? {
          files: Object.entries(config.files ?? {}).map(([key, f]) => ({
            key,
            bucket: f.bucket,
            path: f.path,
            category: f.category,
            purposes: [...f.purposes],
            ...(f.protect ? { protect: f.protect } : {}),
            ...(f.legalHold ? { legalHold: { ...f.legalHold } } : {}),
          })),
        }
      : {}),
    processors: Object.entries(config.processors ?? {}).map(([name, p]) => ({
      name,
      purposes: [...p.purposes],
      ...(p.contract ? { contract: p.contract } : {}),
      ...(p.countries ? { countries: [...p.countries] } : {}),
      ...(p.foreignState ? { foreignState: true } : {}),
    })),
    ...(config.minimumRetention ? { minimumRetention: config.minimumRetention } : {}),
    audit: audit(config),
    safeguards: safeguardsReport(config),
    rights: rightsInfo(config),
    ...(config.children ? { children: childrenEvidence(config) } : {}),
    ...(config.adultsOnly ? { adultsOnly: { note: config.adultsOnly.note, checklist: [...ADULTS_ONLY_CHECKLIST] } } : {}),
    gaps: [],
  };
  report.gaps = gapsOf(report);
  return report;
}

function childrenEvidence(config: DpdpConfig<string>): ChildrenEvidence {
  const purposes = Object.entries(config.purposes);
  return {
    ...(config.children?.partA ? { partA: config.children.partA } : {}),
    exemptions: purposes
      .filter(([, d]) => d.childExempt)
      .map(([purpose, d]) => ({
        purpose,
        item: d.childExempt!.item,
        description: CHILD_EXEMPTIONS[d.childExempt!.item] ?? "",
        ...(d.childExempt!.note ? { note: d.childExempt!.note } : {}),
      })),
    barred: purposes.filter(([, d]) => d.tracking && !d.childExempt).map(([purpose, d]) => ({ purpose, tracking: d.tracking as string })),
    checklist: [...CHILDREN_CHECKLIST],
  };
}

export function requestStats(requests: readonly RightsRequest[], from: string, to: string, now: string): RequestStats {
  const stats: RequestStats = { opened: {}, closed: 0, closedLate: 0, byStatus: {}, overdue: 0 };
  for (const r of requests) {
    if (r.openedAt >= from && r.openedAt < to) stats.opened[r.type] = (stats.opened[r.type] ?? 0) + 1;
    if (r.closedAt && r.closedAt >= from && r.closedAt < to) {
      stats.closed++;
      if (r.closedAt > r.dueAt) stats.closedLate++;
    }
    stats.byStatus[r.status] = (stats.byStatus[r.status] ?? 0) + 1;
    if (r.status === "open" && r.dueAt < now) stats.overdue++;
  }
  return stats;
}

/** What needs attention, from everything else in the report. */
export function gapsOf(r: EvidenceReport): string[] {
  const gaps: string[] = [];
  for (const i of r.audit.filter((i) => i.level === "error")) gaps.push(`Audit error at ${i.path}: ${i.message}`);
  const warnings = r.audit.filter((i) => i.level === "warning");
  if (warnings.length > 0) gaps.push(`${warnings.length} audit warning(s): ${warnings.map((i) => i.path).join(", ")}`);
  for (const s of r.safeguards.filter((s) => s.status === "missing" || s.status === "partly")) {
    gaps.push(`Rule 6(1)${s.clause} ${s.title}: ${s.status === "missing" ? "not recorded" : "partly recorded"}`);
  }
  if (r.requests && !isUnavailable(r.requests)) {
    if (r.requests.overdue > 0) gaps.push(`${r.requests.overdue} rights request(s) open past their due date`);
    if (r.requests.closedLate > 0) gaps.push(`${r.requests.closedLate} rights request(s) answered late in the period`);
  }
  if (r.erasure && !isUnavailable(r.erasure)) {
    if (r.erasure.late > 0) gaps.push(`${r.erasure.late} erasure task(s) past their due date: is the retention runner running?`);
    const manual = r.erasure.byStatus.manual ?? 0;
    if (manual > 0) gaps.push(`${manual} erasure task(s) waiting for a person (manual)`);
  }
  if (r.access && !isUnavailable(r.access)) {
    const n = Object.values(r.access.findings).reduce((a, b) => a + (b ?? 0), 0);
    if (n > 0) gaps.push(`${n} access review finding(s) in the period`);
  }
  if (r.breaches && !isUnavailable(r.breaches)) {
    for (const b of r.breaches) for (const t of b.todo) gaps.push(`Breach ${b.id}: ${t}`);
  }
  const people = r.children?.people;
  if (people && !isUnavailable(people) && people.unknown > 0) {
    gaps.push(
      `${people.unknown} person(s) with no age status recorded, so they are treated as adults: dpdp-kit's default, not a legal position. With children in your config, ask the age where you sign people up and record it with guardians.setAge() (Section 9)`,
    );
  }
  if (r.inactivity && r.inactivity.warningsOverdue > 0) {
    gaps.push(`${r.inactivity.warningsOverdue} inactivity warning(s) overdue: these people can no longer be told 48 hours before their period ends (Rule 8(2))`);
  }
  return gaps;
}

const table = (head: string[], rows: string[][]) =>
  rows.length === 0 ? "_None._" : [`| ${head.join(" | ")} |`, `|${head.map(() => "---").join("|")}|`, ...rows.map((r) => `| ${r.map(cell).join(" | ")} |`)].join("\n");
const cell = (v: string) => v.replace(/\|/g, "\\|").replace(/\n/g, " ");
const counts = (o: Partial<Record<string, number>>) =>
  Object.entries(o)
    .filter(([, n]) => (n ?? 0) > 0)
    .map(([k, n]) => `${k}: ${n}`)
    .join(", ") || "none";
const day = (iso: string) => iso.slice(0, 10);

/** The report as Markdown, ready to save, print or convert to PDF. */
export function formatEvidence(r: EvidenceReport): string {
  const out: string[] = [];
  const section = (title: string, body: string) => out.push(`## ${title}`, "", body, "");
  const unavailable = (v: Unavailable) => `_Not available: ${v.unavailable}._`;

  out.push(`# DPDP Act evidence: ${r.fiduciary.name}`, "");
  out.push(`Generated ${r.generatedAt}${r.period ? `, for ${day(r.period.from)} to ${day(r.period.to)}` : ", from the configuration only"}.`, "");
  out.push(
    "> This report shows what the organisation has declared in its dpdp-kit configuration and what dpdp-kit has recorded. It is evidence of practice, not a certificate of compliance, and it can't see systems dpdp-kit isn't connected to.",
    "",
  );

  section("What needs attention", r.gaps.length === 0 ? "Nothing outstanding." : r.gaps.map((g) => `- ${g}`).join("\n"));

  section(
    "Data Fiduciary",
    [`- Name: ${r.fiduciary.name}`, `- Contact (Section 8(9), Rule 9): ${r.fiduciary.dpo ?? "not set"}`, `- Grievances (Section 8(10)): ${r.fiduciary.grievanceUrl ?? "not set"}`].join("\n"),
  );

  section(
    "Purposes (Sections 4 to 7)",
    table(
      ["Purpose", "Basis", "Description", "Kept"],
      r.purposes.map((p) => [p.purpose, p.basis === "consent" ? "Consent" : `Legitimate use${p.legitimateUse ? `, Section ${p.legitimateUse}` : ""}`, p.description ?? "", p.retain]),
    ),
  );

  section(
    "Personal data held",
    r.data
      .map(
        (t) =>
          `**${t.key}** (\`${t.table}\`)${t.legalHold ? `: kept ${t.legalHold.keep} for ${t.legalHold.reason}, then ${t.legalHold.then === "delete" ? "deleted" : "anonymised"}` : t.erase === "rows" ? ": rows deleted when no purpose needs them" : ""}\n\n` +
          table(["Field", "Category", "Purposes", "Protection"], t.fields.map((f) => [f.field, f.category, f.purposes.join(", "), f.protect ?? ""])),
      )
      .join("\n\n") +
      (r.files
        ? `\n\n**Files in object storage**\n\n${table(
            ["Files", "Bucket", "Folder", "Category", "Purposes", "Protection", "Legal hold"],
            r.files.map((f) => [f.key, f.bucket, f.path, f.category, f.purposes.join(", "), f.protect ?? "", f.legalHold ? `${f.legalHold.keep} for ${f.legalHold.reason}, then deleted` : ""]),
          )}`
        : "") +
      (r.minimumRetention ? `\n\nMinimum retention (Rule 8(3)): ${r.minimumRetention}.` : ""),
  );

  section(
    "Data Processors (Section 8(2), Rule 6(1)(f), Section 16)",
    table(
      ["Processor", "Purposes", "Contract", "Countries"],
      r.processors.map((p) => [p.name, p.purposes.join(", "), p.contract ?? "not recorded", `${p.countries?.join(", ") ?? "not recorded"}${p.foreignState ? " (foreign State)" : ""}`]),
    ),
  );

  section(
    "Security safeguards (Rule 6(1))",
    table(
      ["Clause", "Safeguard", "Status", "Details"],
      r.safeguards.map((s) => [s.clause, s.title, s.status, s.details.join("; ")]),
    ),
  );

  section(
    "How people exercise their rights (Rule 14)",
    [
      `- How to make a request: ${r.rights.how ?? "not published"}`,
      `- Identifiers asked for: ${r.rights.identifiers.join(", ") || "none listed"}`,
      `- Answer within: ${Object.entries(r.rights.responseWithin).map(([t, d]) => `${t} ${d}`).join(", ")}`,
      `- Identity check before acting on a request: ${r.rights.verify}`,
    ].join("\n"),
  );

  if (r.notices) {
    section(
      "Notices shown (Section 5, Rule 3)",
      isUnavailable(r.notices)
        ? unavailable(r.notices)
        : table(["Version", "Language", "Kind", "Purposes", "First shown"], r.notices.map((n) => [n.version, n.language, n.kind, String(n.purposes), n.firstShownAt])),
    );
  }
  if (r.consent) {
    const c = r.consent;
    section(
      "Consent (Section 6)",
      isUnavailable(c)
        ? unavailable(c)
        : [
            `${c.events} consent event(s) from ${c.people} person(s) in the period: ${counts(c.byAction)}.`,
            "",
            table(
              ["Purpose", "In the period", "Granted now", "Objecting now"],
              [...new Set([...Object.keys(c.byPurpose), ...Object.keys(c.grantedNow), ...Object.keys(c.objectedNow)])].map((p) => [
                p,
                counts(c.byPurpose[p] ?? {}),
                String(c.grantedNow[p] ?? 0),
                String(c.objectedNow[p] ?? 0),
              ]),
            ),
          ].join("\n"),
    );
  }
  if (r.requests) {
    const q = r.requests;
    section(
      "Rights requests (Sections 11 to 14)",
      isUnavailable(q)
        ? unavailable(q)
        : [
            `- Opened in the period: ${counts(q.opened)}`,
            `- Answered in the period: ${q.closed}, of which late: ${q.closedLate}`,
            `- All requests now: ${counts(q.byStatus)}`,
            `- Open past their due date now: ${q.overdue}`,
          ].join("\n"),
    );
  }
  if (r.erasure) {
    const e = r.erasure;
    section("Erasure (Section 8(7), Rule 8)", isUnavailable(e) ? unavailable(e) : `Tasks by status: ${counts(e.byStatus)}. Past their due date: ${e.late}.`);
  }
  if (r.access) {
    const a = r.access;
    section(
      "Access review (Rule 6(1)(c))",
      isUnavailable(a)
        ? unavailable(a)
        : [
            `${a.scanned} access(es) reviewed. Findings: ${counts(a.findings)}.`,
            ...(a.examples.length
              ? ["", table(["Kind", "Who", "Whose data", "Finding"], a.examples.map((f) => [f.kind, f.actor, f.subjectId ?? "", f.message]))]
              : []),
          ].join("\n"),
    );
  }
  if (r.breaches) {
    const b = r.breaches;
    section(
      "Breaches (Section 8(6), Rule 7)",
      isUnavailable(b)
        ? unavailable(b)
        : table(
            ["Breach", "Aware", "Status", "Board told", "Detailed report", "People told"],
            b.map((x) => [
              x.id,
              x.awareAt,
              x.status,
              x.boardNotified ? "yes" : "no",
              x.report.sent ? "sent" : `${x.report.overdue ? "overdue" : "due"} ${x.report.dueAt}`,
              `${x.people.sent} of ${x.people.total}`,
            ]),
          ),
    );
  }

  if (r.inactivity) {
    const i = r.inactivity;
    section(
      "Erasure after inactivity (Rule 8(1)–(2), Third Schedule)",
      [
        `- Class declared: ${i.class}`,
        `- Erased after ${i.after} without activity, warned ${i.warnBefore} before; kept: ${i.keep.join(", ") || "nothing"}`,
        `- People tracked: ${i.tracked}`,
        `- Warnings due and not sent: ${i.warningsPending}, of which overdue: ${i.warningsOverdue}`,
        `- Warned since their last activity: ${i.warningsSent}`,
        `- Erasure scheduled: ${i.erasureScheduled}`,
      ].join("\n"),
    );
  }

  if (r.children) {
    const c = r.children;
    const p = c.people;
    section(
      "Children (Section 9, Rules 10 to 12)",
      [
        `- Part A class of the Fourth Schedule: ${c.partA ?? "none"}`,
        `- Refused for children (Section 9(3)): ${c.barred.map((b) => `${b.purpose} (${b.tracking})`).join(", ") || "none"}`,
        "",
        c.exemptions.length
          ? table(["Purpose", "Fourth Schedule", "Limited to"], c.exemptions.map((e) => [e.purpose, `${e.item}: ${e.description}`, e.note ?? "not recorded"]))
          : "No purposes exempt under the Fourth Schedule.",
        "",
        p === undefined
          ? ""
          : isUnavailable(p)
            ? unavailable(p)
            : [
                `- People by age status: adult ${p.adult} (of which self-declared ${p.selfDeclaredAdults}), child ${p.child}, guarded adult ${p.guardedAdult}, not recorded ${p.unknown}`,
                `- Guardians verified, by method: ${counts(p.verifiedGuardians)}`,
              ].join("\n"),
        "",
        "To review:",
        ...c.checklist.map((x) => `- ${x}`),
      ]
        .join("\n")
        .replace(/\n{3,}/g, "\n\n"),
    );
  }

  if (r.adultsOnly) {
    section(
      "Children (Section 9)",
      [
        "Declared adults only: the service refuses anyone under 18 (a child, Section 2(f)). dpdp-kit records no age status for children and no consent from a parent or guardian (Section 9(1)).",
        "",
        `How children are refused: ${r.adultsOnly.note || "not recorded"}`,
        "",
        "To review:",
        ...r.adultsOnly.checklist.map((x) => `- ${x}`),
      ].join("\n"),
    );
  }

  const errors = r.audit.filter((i) => i.level === "error");
  const warnings = r.audit.filter((i) => i.level === "warning");
  section(
    "Configuration audit",
    errors.length + warnings.length === 0 ? "No problems found." : table(["Level", "Where", "Problem"], [...errors, ...warnings].map((i) => [i.level, i.path, i.message])),
  );

  return `${out.join("\n").trimEnd()}\n`;
}

