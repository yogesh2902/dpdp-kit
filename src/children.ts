// Children's data (Section 9, Rules 10 to 12): who is a child or has a lawful guardian, who
// consents for them, how that person was checked, and which consents count for them.
//
// Rule 10 asks you to check that the person who says they are the parent is an identifiable adult.
// It doesn't ask you to check, and dpdp-kit doesn't claim, that they are the child's parent.
import type { DpdpConfig, PurposeDef } from "./config.js";
import { DpdpError } from "./errors.js";
import type { ConsentEvent } from "./store.js";
import type { AgeStatus, Subject, SubjectStore, SubjectWrite } from "./subjects.js";

/** Who consents for the person: a child's parent, or a lawful guardian (of a child, or under Rule 11). */
export type GuardianKind = "parent" | "lawful-guardian";

/**
 * How the guardian was checked.
 *
 * Rule 10, for a child's parent or guardian, that they are an identifiable adult:
 * - `held-records`: reliable details of identity and age you already hold, e.g. from their own account.
 * - `provided-details`: details of identity and age they gave you voluntarily.
 * - `virtual-token`: a virtual token mapped to those details, from an entity authorised by law or the
 *   government, e.g. DigiLocker.
 *
 * Rule 11, for the lawful guardian of a person with disability, that they were appointed:
 * - `court-order`: by a court.
 * - `rpwd-s15`: by a designated authority under Section 15 of the Rights of Persons with Disabilities Act, 2016.
 * - `national-trust-s13`: by a local level committee under Section 13 of the National Trust Act, 1999.
 */
export type GuardianMethod = "held-records" | "provided-details" | "virtual-token" | "court-order" | "rpwd-s15" | "national-trust-s13";

export const RULE_10_METHODS: readonly GuardianMethod[] = ["held-records", "provided-details", "virtual-token"];
export const RULE_11_METHODS: readonly GuardianMethod[] = ["court-order", "rpwd-s15", "national-trust-s13"];
export const GUARDIAN_METHODS: readonly GuardianMethod[] = [...RULE_10_METHODS, ...RULE_11_METHODS];

/** What your `verifyGuardian` hook receives. */
export interface VerifyGuardianInput {
  /** The child, or the person with disability. */
  wardId: string;
  ageStatus: AgeStatus;
  /** The person consenting for them. */
  guardianId: string;
  kind: GuardianKind;
  /** Whatever your verification form collected, e.g. a DigiLocker token or a court order number. */
  details: Readonly<Record<string, unknown>>;
}

/**
 * What your `verifyGuardian` hook returns. On success, say how you checked (`method`) and, if there
 * is one, a reference to the check (`ref`, e.g. a token id or order number). Never return the
 * details themselves: they aren't needed as proof, and dpdp-kit stores what you return.
 */
export type VerifyGuardianResult = { ok: true; method: GuardianMethod; ref?: string } | { ok: false; reason?: string };

/**
 * How an age status was established. Free text is allowed; these are the common ones.
 * `"self-declared"` adults are counted separately in the evidence report.
 */
export type AgeBasis = "self-declared" | "declared-by-guardian" | "date-of-birth" | "document" | "came-of-age" | (string & {});

/** A guardian's link to a ward, as kept in the ward's row. */
export interface GuardianLink {
  id: string;
  kind: GuardianKind;
  linkedAt: string;
  /** The latest successful check. Absent until `guardians.verify()` succeeds. */
  verified?: { method: GuardianMethod; ref?: string; at: string };
}

/** One person's age status and guardian. */
export interface SubjectStatus {
  subjectId: string;
  ageStatus?: AgeStatus;
  /** The day a child turns 18. */
  adultOn?: string;
  ageBasis?: AgeBasis;
  /** Whether only a guardian consents for them now: a child before `adultOn`, or a guarded adult. */
  needsGuardian: boolean;
  guardian?: GuardianLink;
}

/** One entry of a person's `data.history`, kept in their row. The last 100 are kept. */
export type ChildHistoryEntry =
  | { at: string; event: "age-set"; status: AgeStatus; basis: string; adultOn?: string; override?: string }
  | { at: string; event: "guardian-linked"; guardianId: string; kind: GuardianKind }
  | { at: string; event: "verification"; guardianId: string; ok: boolean; method?: GuardianMethod; ref?: string; reason?: string }
  | { at: string; event: "came-of-age"; guardianId?: string };

const HISTORY_LIMIT = 100;

/** Evidence keys dpdp-kit reserves. Apps can't set them, so a guardian's consent can't be forged. */
export const RESERVED_EVIDENCE_PREFIX = "dpdp:";

/** The evidence keys of a consent event made by a guardian. */
export const GUARDIAN_EVIDENCE = {
  guardian: "dpdp:guardian",
  kind: "dpdp:guardianKind",
  verifiedBy: "dpdp:verifiedBy",
  verifiedAt: "dpdp:verifiedAt",
  ref: "dpdp:verificationRef",
} as const;

/** Who made a consent event on a ward's behalf, and how they were checked. */
export interface GuardianEvidence {
  guardianId: string;
  kind: GuardianKind;
  verifiedBy: GuardianMethod;
  verifiedAt: string;
  ref?: string;
}

/** The guardian who made this consent event, or undefined if the person made it themselves. */
export function guardianOf(event: Pick<ConsentEvent, "evidence">): GuardianEvidence | undefined {
  const e = event.evidence;
  const id = e?.[GUARDIAN_EVIDENCE.guardian];
  if (!e || !id) return undefined;
  const ref = e[GUARDIAN_EVIDENCE.ref];
  return {
    guardianId: id,
    kind: e[GUARDIAN_EVIDENCE.kind] as GuardianKind,
    verifiedBy: e[GUARDIAN_EVIDENCE.verifiedBy] as GuardianMethod,
    verifiedAt: e[GUARDIAN_EVIDENCE.verifiedAt] ?? "",
    ...(ref !== undefined ? { ref } : {}),
  };
}

/** Why `consent.check()` refused. */
export type ConsentDenial =
  /** A consent purpose the person hasn't granted, or has withdrawn. */
  | "not-granted"
  /** A Section 7(a) use the person objected to. */
  | "objected"
  /** A child or guarded adult, and no verified guardian has granted it (Section 9(1)). */
  | "guardian-required"
  /** Tracking, behavioural monitoring or targeted advertising, which Section 9(3) bars for children. */
  | "child-barred";

export type ConsentCheck = { allowed: true } | { allowed: false; reason: ConsentDenial };

/**
 * How Section 9 treats a purpose for a ward:
 * - `normal`: as for anyone else. Fourth Schedule exemptions, and legitimate uses.
 * - `barred`: refused (Section 9(3)).
 * - `guardian`: only a verified guardian's consent counts (Section 9(1)).
 *
 * Section 9(3) and the Fourth Schedule (Rule 12) are about children. For a person with disability
 * who has a lawful guardian, only 9(1) applies: their guardian consents to every consent purpose.
 */
export function childRule(def: Pick<PurposeDef, "basis" | "tracking" | "childExempt">, ageStatus?: AgeStatus): "normal" | "barred" | "guardian" {
  if (ageStatus === "guarded-adult") return def.basis === "consent" ? "guardian" : "normal";
  if (def.childExempt) return "normal";
  if (def.tracking) return "barred";
  return def.basis === "consent" ? "guardian" : "normal";
}

/** Today's date in UTC (`YYYY-MM-DD`). A child becomes an adult from the start of `adultOn` in UTC. */
export const dayOf = (iso: string): string => iso.slice(0, 10);

/** Whether only a guardian consents for this person on `today`. */
export function needsGuardian(subject: Pick<Subject, "ageStatus" | "adultOn"> | undefined, today: string): boolean {
  if (subject?.ageStatus === "guarded-adult") return true;
  return subject?.ageStatus === "child" && (subject.adultOn === undefined || today < subject.adultOn);
}

/**
 * Consent purposes granted by the guardian who is linked and verified now (`currentGuardian`): a
 * ward's own grants don't count, nor do a replaced guardian's, but anyone's withdrawal does.
 */
export function guardianGranted(events: readonly ConsentEvent[], guardianId: string | undefined): Set<string> {
  const granted = new Set<string>();
  for (const e of events) {
    if (e.action === "grant" && guardianId !== undefined && guardianOf(e)?.guardianId === guardianId) for (const p of e.purposes) granted.add(p);
    else if (e.action === "withdraw") for (const p of e.purposes) granted.delete(p);
  }
  return granted;
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const isDate = (v: unknown): v is string => typeof v === "string" && DATE.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`)) && new Date(`${v}T00:00:00Z`).toISOString().startsWith(v);
const AGE_STATUSES: readonly AgeStatus[] = ["adult", "child", "guarded-adult"];
const KINDS: readonly GuardianKind[] = ["parent", "lawful-guardian"];

interface ChildData {
  age?: { basis: string; setAt: string; override?: string };
  guardian?: GuardianLink;
  history?: ChildHistoryEntry[];
}
const dataOf = (s: Subject | undefined): ChildData & Record<string, unknown> => (s?.data ?? {}) as ChildData & Record<string, unknown>;

/** The guardian linked to this person now and verified, whose consents count for them. */
export function currentGuardian(subject: Subject | undefined): string | undefined {
  const link = dataOf(subject).guardian;
  return subject?.guardianId !== undefined && link?.id === subject.guardianId && link.verified ? link.id : undefined;
}

export function statusOf(subjectId: string, subject: Subject | undefined, today: string): SubjectStatus {
  const data = dataOf(subject);
  const guardian = subject?.guardianId !== undefined && data.guardian?.id === subject.guardianId ? data.guardian : undefined;
  return {
    subjectId,
    ...(subject?.ageStatus ? { ageStatus: subject.ageStatus } : {}),
    ...(subject?.adultOn ? { adultOn: subject.adultOn } : {}),
    ...(data.age?.basis ? { ageBasis: data.age.basis } : {}),
    needsGuardian: needsGuardian(subject, today),
    ...(guardian ? { guardian: structuredClone(guardian) } : {}),
  };
}

/** What the guardians API needs from `createDpdp`. */
export interface GuardiansContext {
  config: DpdpConfig<string>;
  store: () => SubjectStore;
  now: () => string;
  maxRetries: number;
  verifyGuardian: ((input: VerifyGuardianInput) => VerifyGuardianResult | Promise<VerifyGuardianResult>) | undefined;
  emit: (event: "guardian.linked" | "guardian.verified" | "subject.age-set" | "subject.came-of-age", payload: object) => void;
}

/** The input of `guardians.setAge()`. */
export interface SetAgeInput {
  status: AgeStatus;
  /** For a child: the day they turn 18 (`YYYY-MM-DD`). Keep this, not the date of birth. */
  adultOn?: string;
  /** How you know, e.g. `"self-declared"`, `"date-of-birth"`, `"document"`. */
  basis: AgeBasis;
  /**
   * Why someone who needs a guardian may now consent for themselves before `adultOn`, e.g.
   * `"Date of birth corrected from passport, support:anita"`. Without it that change is refused
   * with `age-status-locked`.
   */
  override?: string;
}

export function createGuardians(ctx: GuardiansContext) {
  const subjects = () => ctx.store();
  const today = () => dayOf(ctx.now());

  function checkId(id: unknown, name: string): asserts id is string {
    if (typeof id !== "string" || id.length === 0) throw new DpdpError("invalid-subject", `${name} must be a non-empty string`);
  }

  const withHistory = (data: ChildData & Record<string, unknown>, entry: ChildHistoryEntry) => ({
    ...data,
    history: [...(data.history ?? []), entry].slice(-HISTORY_LIMIT),
  });

  /**
   * Change one person's row: read it, apply the change, and save it only if nobody saved it in
   * between. Columns and `data` keys the change doesn't touch (the inactivity warning, for one) stay.
   */
  async function change(subjectId: string, apply: (current: Subject | undefined) => SubjectWrite | undefined): Promise<Subject | undefined> {
    for (let attempt = 1; ; attempt++) {
      const current = await subjects().getSubject(subjectId);
      const next = apply(current);
      if (!next) return current;
      const at = ctx.now();
      if (await subjects().putSubject(next, current?.version, at)) {
        return {
          ...next,
          ...(current?.lastActiveAt !== undefined ? { lastActiveAt: current.lastActiveAt } : {}),
          version: (current?.version ?? 0) + 1,
          updatedAt: at,
        };
      }
      if (attempt >= ctx.maxRetries) throw new DpdpError("write-conflict", `Gave up after ${ctx.maxRetries} conflicting updates for one person`);
      await new Promise((r) => setTimeout(r, Math.random() * 5 * attempt));
    }
  }

  /** The row as `putSubject` writes it, from what's stored. */
  const writable = (subjectId: string, s: Subject | undefined): SubjectWrite => {
    if (!s) return { subjectId, data: {} };
    const { lastActiveAt: _a, version: _v, updatedAt: _u, ...rest } = s;
    return rest;
  };

  async function wardLink(wardId: string, guardianId?: string): Promise<{ subject: Subject; link: GuardianLink }> {
    const subject = await subjects().getSubject(wardId);
    const link = dataOf(subject).guardian;
    if (!subject || !link || subject.guardianId !== link.id || !needsGuardian(subject, today()) || (guardianId !== undefined && link.id !== guardianId)) {
      throw new DpdpError("not-a-ward", guardianId !== undefined ? `${wardId} isn't a ward of ${guardianId}` : `${wardId} has no guardian linked: call guardians.link() first`);
    }
    return { subject, link };
  }

  const api = {
    /**
     * Record a person's age status: `"child"` (under 18, Section 2(f)), `"adult"`, or
     * `"guarded-adult"` (a person with disability who has a lawful guardian, Rule 11). A child's
     * status ends on `adultOn`. Making someone who needs a guardian consent for themselves earlier
     * needs `override`, or it is refused with `age-status-locked`.
     */
    async setAge(subjectId: string, input: SetAgeInput): Promise<SubjectStatus> {
      checkId(subjectId, "subjectId");
      if (!input || !AGE_STATUSES.includes(input.status)) throw new DpdpError("invalid-input", `status must be one of ${AGE_STATUSES.join(", ")}`);
      if (typeof input.basis !== "string" || !input.basis.trim()) throw new DpdpError("invalid-input", 'Say how you know the age: basis, e.g. "self-declared" or "date-of-birth"');
      if (input.adultOn !== undefined && (input.status !== "child" || !isDate(input.adultOn))) {
        throw new DpdpError("invalid-input", input.status !== "child" ? "adultOn only applies to a child" : 'adultOn must be a date, e.g. "2031-04-05"');
      }
      if (input.override !== undefined && (typeof input.override !== "string" || !input.override.trim())) {
        throw new DpdpError("invalid-input", "override must say why, in a sentence");
      }
      if (input.adultOn !== undefined && input.adultOn <= today()) {
        throw new DpdpError("invalid-input", `adultOn ${input.adultOn} has come: record them as an adult instead`);
      }
      let previous: Subject | undefined;
      const saved = await change(subjectId, (current) => {
        previous = current;
        const next: SubjectWrite = { ...writable(subjectId, current), ageStatus: input.status };
        if (input.adultOn !== undefined) next.adultOn = input.adultOn;
        else delete next.adultOn;
        // Anything that lets them consent for themselves sooner: adult now, an earlier adultOn, or
        // a guarded adult (who never comes of age) recorded as a child.
        const end = (s: Pick<Subject, "ageStatus" | "adultOn">) => (s.ageStatus === "guarded-adult" ? "∞" : (s.adultOn ?? "∞"));
        const sooner = needsGuardian(current, today()) && (!needsGuardian(next, today()) || end(next) < end(current!));
        if (sooner && input.override === undefined) {
          throw new DpdpError(
            "age-status-locked",
            `${subjectId} is recorded as ${current!.ageStatus === "child" ? `a child until ${current!.adultOn ?? "you record otherwise"}` : "a person with a lawful guardian"}: pass override with the reason to change that`,
          );
        }
        // A guardian consents only for someone who needs one, and a change between child and guarded
        // adult needs the right kind of guardian (Rule 10 or 11), linked and checked again.
        const { guardian: link, ...rest } = dataOf(current);
        const keepLink = needsGuardian(next, today()) && (current?.ageStatus === undefined || current.ageStatus === next.ageStatus);
        if (!keepLink) delete next.guardianId;
        const age = { basis: input.basis, setAt: ctx.now(), ...(input.override !== undefined ? { override: input.override } : {}) };
        next.data = withHistory(
          { ...rest, ...(keepLink && link ? { guardian: link } : {}), age },
          {
            at: ctx.now(),
            event: "age-set",
            status: input.status,
            basis: input.basis,
            ...(input.adultOn !== undefined ? { adultOn: input.adultOn } : {}),
            ...(input.override !== undefined ? { override: input.override } : {}),
          },
        );
        return next;
      });
      const status = statusOf(subjectId, saved, today());
      ctx.emit("subject.age-set", { subject: status, ...(previous?.ageStatus ? { previous: previous.ageStatus } : {}) });
      return status;
    },

    /**
     * Record who consents for a child (`kind: "parent"` or `"lawful-guardian"`) or for a person with
     * disability (`"lawful-guardian"`, Rule 11). Record the ward's age status first. Linking a
     * different guardian replaces the old link, and the new one must be verified.
     */
    async link(wardId: string, guardianId: string, input: { kind: GuardianKind }): Promise<SubjectStatus> {
      checkId(wardId, "wardId");
      checkId(guardianId, "guardianId");
      if (wardId === guardianId) throw new DpdpError("invalid-input", "A person can't be their own guardian");
      if (!input || !KINDS.includes(input.kind)) throw new DpdpError("invalid-input", `kind must be one of ${KINDS.join(", ")}`);
      const guardian = await subjects().getSubject(guardianId);
      if (needsGuardian(guardian, today())) throw new DpdpError("invalid-input", `${guardianId} is recorded as needing a guardian themselves, so can't consent for someone else`);
      let linked = false;
      const saved = await change(wardId, (current) => {
        if (!needsGuardian(current, today())) {
          throw new DpdpError("invalid-input", `Record that ${wardId} is a child or a person with a lawful guardian first, with guardians.setAge()`);
        }
        if (current!.ageStatus === "guarded-adult" && input.kind !== "lawful-guardian") {
          throw new DpdpError("invalid-input", "An adult with disability has a lawful guardian (Rule 11), not a parent: use kind: \"lawful-guardian\"");
        }
        const data = dataOf(current);
        if (current!.guardianId === guardianId && data.guardian?.id === guardianId && data.guardian.kind === input.kind) return undefined;
        linked = true;
        return {
          ...writable(wardId, current),
          guardianId,
          data: withHistory(
            { ...data, guardian: { id: guardianId, kind: input.kind, linkedAt: ctx.now() } },
            { at: ctx.now(), event: "guardian-linked", guardianId, kind: input.kind },
          ),
        };
      });
      const status = statusOf(wardId, saved, today());
      if (linked) ctx.emit("guardian.linked", { ward: status });
      return status;
    },

    /**
     * Check the linked guardian through your `verifyGuardian` hook, and record the attempt, whatever
     * the result. Throws `guardian-verification-failed` when the hook says no. Pass `guardian` to
     * make sure the person checked is the one linked, e.g. the signed-in user.
     */
    async verify(wardId: string, details: Readonly<Record<string, unknown>> = {}, options: { guardian?: string } = {}): Promise<SubjectStatus> {
      checkId(wardId, "wardId");
      const hook = ctx.verifyGuardian;
      if (!hook) throw new DpdpError("invalid-config", "Pass verifyGuardian to createDpdp: your check that the guardian is an identifiable adult (Rule 10) or was appointed (Rule 11)");
      const { subject, link } = await wardLink(wardId, options.guardian);
      const allowed = subject.ageStatus === "guarded-adult" ? RULE_11_METHODS : link.kind === "parent" ? RULE_10_METHODS : GUARDIAN_METHODS;

      let result: VerifyGuardianResult;
      try {
        result = await hook({ wardId, ageStatus: subject.ageStatus!, guardianId: link.id, kind: link.kind, details: structuredClone(details) });
      } catch (err) {
        await record({ ok: false, reason: "error" });
        throw err;
      }
      const ok = result?.ok === true && allowed.includes(result.method);
      const reason = result?.ok === true ? `method ${JSON.stringify(result.method)} doesn't apply` : (result as { reason?: string } | undefined)?.reason;
      const saved = await record(ok ? (result as { ok: true; method: GuardianMethod; ref?: string }) : { ok: false, ...(reason ? { reason: String(reason) } : {}) });
      if (!ok) {
        throw new DpdpError(
          result?.ok === true ? "invalid-input" : "guardian-verification-failed",
          result?.ok === true
            ? `verifyGuardian returned method ${JSON.stringify(result.method)}; for this guardian use one of ${allowed.join(", ")}`
            : `The guardian of ${wardId} couldn't be verified${reason ? `: ${reason}` : ""}`,
        );
      }
      if (currentGuardian(saved) !== link.id) {
        throw new DpdpError("write-conflict", `The guardian of ${wardId} changed while they were being checked: verify again`);
      }
      const status = statusOf(wardId, saved, today());
      ctx.emit("guardian.verified", { ward: status });
      return status;

      async function record(r: { ok: true; method: GuardianMethod; ref?: string } | { ok: false; reason?: string }) {
        return change(wardId, (current) => {
          const data = dataOf(current);
          // The guardian changed meanwhile: record the attempt, but don't verify the new one.
          const same = current?.guardianId === link.id && data.guardian?.id === link.id;
          const at = ctx.now();
          const entry: ChildHistoryEntry = r.ok
            ? { at, event: "verification", guardianId: link.id, ok: true, method: r.method, ...(r.ref !== undefined ? { ref: String(r.ref) } : {}) }
            : { at, event: "verification", guardianId: link.id, ok: false, ...(r.reason !== undefined ? { reason: r.reason } : {}) };
          const guardian = r.ok && same ? { ...data.guardian!, verified: { method: r.method, ...(r.ref !== undefined ? { ref: String(r.ref) } : {}), at } } : data.guardian;
          return { ...writable(wardId, current), data: withHistory({ ...data, ...(guardian ? { guardian } : {}) }, entry) };
        });
      }
    },

    /** A person's age status and guardian. */
    async status(subjectId: string): Promise<SubjectStatus> {
      checkId(subjectId, "subjectId");
      return statusOf(subjectId, await subjects().getSubject(subjectId), today());
    },

    /** The people this guardian is linked to and still consents for. */
    async wards(guardianId: string): Promise<SubjectStatus[]> {
      checkId(guardianId, "guardianId");
      const list = await subjects().listWards(guardianId);
      return list.map((s) => statusOf(s.subjectId, s, today())).filter((s) => s.needsGuardian && s.guardian?.id === guardianId);
    },

    /** Evidence keys for a consent event the guardian makes for the ward. Throws unless the link is verified. */
    async evidenceFor(wardId: string, guardianId: string): Promise<Record<string, string>> {
      checkId(wardId, "subjectId");
      checkId(guardianId, "guardian");
      const { link } = await wardLink(wardId, guardianId);
      if (!link.verified) throw new DpdpError("guardian-not-verified", `Verify ${guardianId} with guardians.verify() before they consent for ${wardId}`);
      if (needsGuardian(await subjects().getSubject(guardianId), today())) {
        throw new DpdpError("guardian-not-verified", `${guardianId} is now recorded as needing a guardian themselves, so can't consent for ${wardId}`);
      }
      return {
        [GUARDIAN_EVIDENCE.guardian]: guardianId,
        [GUARDIAN_EVIDENCE.kind]: link.kind,
        [GUARDIAN_EVIDENCE.verifiedBy]: link.verified.method,
        [GUARDIAN_EVIDENCE.verifiedAt]: link.verified.at,
        ...(link.verified.ref !== undefined ? { [GUARDIAN_EVIDENCE.ref]: link.verified.ref } : {}),
      };
    },

    /**
     * Children whose `adultOn` has come: recorded as adults, and their guardian link ended. Consents
     * their guardian gave stay valid. Rule 11 wards never change on their own.
     */
    async comeOfAge(limit = 200): Promise<string[]> {
      const done: string[] = [];
      for (;;) {
        const batch = await subjects().listComingOfAge({ on: today(), limit });
        if (batch.length === 0) return done;
        for (const s of batch) {
          let former: string | undefined;
          let flipped = false;
          const saved = await change(s.subjectId, (current) => {
            flipped = false;
            if (!current || current.ageStatus !== "child" || current.adultOn === undefined || current.adultOn > today()) return undefined;
            flipped = true;
            former = current.guardianId;
            const { guardianId: _g, adultOn: _a, ...rest } = writable(s.subjectId, current);
            return {
              ...rest,
              ageStatus: "adult",
              data: withHistory(
                { ...dataOf(current), age: { basis: "came-of-age", setAt: ctx.now() } },
                { at: ctx.now(), event: "came-of-age", ...(former !== undefined ? { guardianId: former } : {}) },
              ),
            };
          });
          if (!flipped) continue;
          done.push(s.subjectId);
          ctx.emit("subject.came-of-age", { subject: statusOf(s.subjectId, saved, today()), ...(former !== undefined ? { guardianId: former } : {}) });
        }
        if (batch.length < limit) return done;
      }
    },
  };
  return api;
}

export type Guardians = Omit<ReturnType<typeof createGuardians>, "evidenceFor" | "comeOfAge">;
