// Ready-made, unstyled screens built on the hooks: semantic HTML with stable `dpdp-*` class names
// and `data-state` attributes. Import "dpdp-kit/react/styles.css" for the default look.
import { type FormEvent, type ReactNode, useEffect, useId, useRef, useState } from "react";
import type { NoticeLanguage } from "../languages.js";
import type { NoticeKind } from "../notice.js";
import type { RequestType } from "../records.js";
import { DpdpClientError } from "../client.js";
import type { Ward } from "../http.js";
import { useAge, useChanged, useConsents, useDpdpClient, useMyData, useNominees, useNotice, useNoticeLanguages, useRequests, useRights, useWards } from "./hooks.js";
import { DEFAULT_LABELS, type Labels } from "./labels.js";
import { adultOnFrom, answerTime, birthOk, fieldLabel, languageName, noticeParts, show, splitLinks, switchable, todayInIndia } from "./shared.js";

export { DEFAULT_LABELS, type Labels } from "./labels.js";

const cx = (...names: Array<string | false | undefined>) => names.filter(Boolean).join(" ");

/** A text with any URLs in it made into links. */
function Linkified({ text }: { text: string }) {
  return <>{splitLinks(text).map((p, i) => (p.url ? <a key={i} href={p.text} target="_blank" rel="noreferrer">{p.text}</a> : p.text))}</>;
}

/** An on/off switch: a button with `role="switch"`, labelled by the text next to it. */
function Switch(props: { on: boolean; disabled?: boolean; onChange(on: boolean): void; labelledBy: string; describedBy?: string }) {
  return (
    <button
      type="button"
      role="switch"
      className="dpdp-switch"
      aria-checked={props.on}
      aria-labelledby={props.labelledBy}
      {...(props.describedBy ? { "aria-describedby": props.describedBy } : {})}
      data-state={props.on ? "on" : "off"}
      disabled={props.disabled}
      onClick={() => props.onChange(!props.on)}
    >
      <span className="dpdp-switch-thumb" aria-hidden="true" />
    </button>
  );
}

function Status({ loading, error, labels, retry }: { loading: boolean; error: unknown; labels: Labels; retry(): void }) {
  if (error) {
    return (
      <p className="dpdp-error" role="alert">
        {labels.failed}{" "}
        <button type="button" className="dpdp-link-button" onClick={retry}>
          {labels.retry}
        </button>
      </p>
    );
  }
  return loading ? <p className="dpdp-loading" aria-busy="true">{labels.loading}</p> : null;
}


export interface LanguagePickerProps {
  value: NoticeLanguage;
  onChange(language: NoticeLanguage): void;
  labels?: Partial<Labels>;
}

/** A select of the languages the notice is available in, each in its own script. Hidden when there's only English. */
export function LanguagePicker({ value, onChange, labels }: LanguagePickerProps) {
  const l = { ...DEFAULT_LABELS, ...labels };
  const { data } = useNoticeLanguages();
  const id = useId();
  if (!data || data.length < 2) return null;
  return (
    <div className="dpdp-language">
      <label htmlFor={id}>{l.language}</label>
      <select id={id} value={value} onChange={(e) => onChange(e.target.value as NoticeLanguage)}>
        {data.map((code) => (
          <option key={code} value={code} lang={code}>
            {languageName(code)}
          </option>
        ))}
      </select>
    </div>
  );
}

export interface ConsentNoticeProps<P extends string = string> {
  /** The language to start in. The person can pick another when there are translations. Default English. */
  language?: NoticeLanguage;
  /** `"existing-users"` for people whose data you held before asking; shows the notice without choices. */
  kind?: NoticeKind;
  /** Called after the choice is recorded: the purposes granted (none for "Reject all") and the language shown. */
  onDone?(result: { granted: P[]; language: NoticeLanguage }): void;
  labels?: Partial<Labels>;
  className?: string;
  /**
   * Choose for this ward, as their checked parent or guardian (from `useWards()`): the switches start
   * as the ward's current consents, purposes refused for children are left out, and the choice is
   * sent for the ward. `<GuardianConsent>` sets it for you.
   */
  ward?: Ward<P>;
}

/** Whether the server refused because a parent or guardian has to choose (Section 9). */
const forGuardian = (err: unknown) => err instanceof DpdpClientError && (err.code === "guardian-required" || err.code === "child-barred");

/**
 * The consent request (Section 6) with the notice (Section 5, Rule 3): the notice's own text, in
 * the person's language, with a switch on each purpose, every one off to start with. "Accept
 * selected" and "Reject all" look the same, so neither is pushed. The server records the grant
 * with the notice's version and keeps the notice as proof.
 */
export function ConsentNotice<P extends string = string>({ language: initial = "en", kind = "consent", onDone, labels, className, ward }: ConsentNoticeProps<P>) {
  const l = { ...DEFAULT_LABELS, ...labels };
  const [language, setLanguage] = useState<NoticeLanguage>(initial);
  const notice = useNotice({ language, kind });
  const client = useDpdpClient<P>();
  const changed = useChanged();
  const [chosen, setChosen] = useState<ReadonlySet<P>>(new Set(ward?.consents ?? []));
  const [state, setState] = useState<"idle" | "saving" | "failed" | "guardian">("idle");
  const id = useId();

  const n = notice.data;
  // The notice text is what was saved as proof: show its lines, with each purpose's two as a choice.
  const parts = n ? noticeParts(n) : undefined;
  const items = parts?.items.filter((i) => !ward?.refused.includes(i.purpose as P)) ?? [];

  async function finish(granted: P[]) {
    const grant = ward ? granted.filter((p) => !ward.consents.includes(p)) : granted;
    // Only the consent request changes a ward's choices; "Continue" on the notice for existing users doesn't.
    const withdraw = ward && kind === "consent" ? ward.consents.filter((p) => !granted.includes(p) && items.some((i) => i.purpose === p)) : [];
    if (grant.length > 0 || withdraw.length > 0) {
      setState("saving");
      try {
        if (ward) {
          if (grant.length > 0) await client.grantForWard(ward.subjectId, grant, { language });
          if (withdraw.length > 0) await client.withdrawForWard(ward.subjectId, withdraw);
          changed("wards");
        } else {
          await client.grant(grant, { language });
          changed("consents", "data");
        }
      } catch (err) {
        setState(forGuardian(err) ? "guardian" : "failed");
        if (ward) changed("wards");
        return;
      }
    }
    setState("idle");
    onDone?.({ granted, language });
  }

  return (
    <section className={cx("dpdp-notice", className)} aria-labelledby={`${id}-title`} data-state={notice.loading ? "loading" : "ready"} lang={language}>
      <LanguagePicker value={language} onChange={setLanguage} labels={l} />
      <Status loading={notice.loading && !n} error={notice.error} labels={l} retry={notice.reload} />
      {n && parts && (
        <>
          <h2 id={`${id}-title`} className="dpdp-title">{parts.title}</h2>
          {parts.intro.map((line, i) => (
            <p key={i} className="dpdp-intro"><Linkified text={line} /></p>
          ))}
          <ul className="dpdp-purposes">
            {items.map(({ purpose: key, text, data: dataLine }, i) => {
              const purpose = key as P;
              const on = chosen.has(purpose);
              return (
                <li key={purpose} className="dpdp-purpose" data-state={on ? "on" : "off"}>
                  <div className="dpdp-purpose-text">
                    <span id={`${id}-${i}`} className="dpdp-purpose-name">{text}</span>
                    <span id={`${id}-${i}-data`} className="dpdp-purpose-data">{dataLine}</span>
                  </div>
                  {kind === "consent" && (
                    <Switch
                      on={on}
                      disabled={state === "saving"}
                      labelledBy={`${id}-${i}`}
                      describedBy={`${id}-${i}-data`}
                      onChange={(next) => setChosen((s) => (next ? new Set([...s, purpose]) : new Set([...s].filter((p) => p !== purpose))))}
                    />
                  )}
                </li>
              );
            })}
          </ul>
          <div className="dpdp-notice-footer">
            {parts.footer.map((line, i) => (
              <p key={i}><Linkified text={line} /></p>
            ))}
          </div>
          {ward && ward.refused.length > 0 && <p className="dpdp-notice-footer">{l.refusedForChildren}</p>}
          {(state === "failed" || state === "guardian") && <p className="dpdp-error" role="alert">{state === "guardian" ? l.guardianRequired : l.notSaved}</p>}
          <div className="dpdp-actions">
            {kind === "consent" ? (
              <>
                <button type="button" className="dpdp-button" disabled={state === "saving"} onClick={() => finish([])}>
                  {l.rejectAll}
                </button>
                <button type="button" className="dpdp-button" disabled={state === "saving"} onClick={() => finish(items.map((i) => i.purpose as P).filter((p) => chosen.has(p)))}>
                  {l.acceptSelected}
                </button>
              </>
            ) : (
              <button type="button" className="dpdp-button" onClick={() => finish([])}>
                {l.continue}
              </button>
            )}
          </div>
        </>
      )}
    </section>
  );
}

function Section({ heading, intro, children, className }: { heading: string; intro?: string; children: ReactNode; className: string }) {
  const id = useId();
  return (
    <section className={cx("dpdp-section", className)} aria-labelledby={id}>
      <h2 id={id} className="dpdp-heading">{heading}</h2>
      {intro && <p className="dpdp-section-intro">{intro}</p>}
      {children}
    </section>
  );
}


/**
 * The person's consents and Section 7(a) objections as switches; withdrawing is as easy as granting
 * (Section 6(4)). Each consent purpose shows the notice's own words and data, and the full notice
 * is one tap away, so a consent given here is accompanied by the notice (Section 5(1)) and recorded
 * against the version shown, in the language shown. Objecting asks for confirmation first.
 */
export function ConsentSettings({ labels, language: initial = "en" }: { labels?: Partial<Labels>; language?: NoticeLanguage }) {
  const l = { ...DEFAULT_LABELS, ...labels };
  const consents = useConsents();
  const [language, setLanguage] = useState<NoticeLanguage>(initial);
  const notice = useNotice({ language });
  const parts = notice.data ? noticeParts(notice.data) : undefined;
  const [said, setSaid] = useState<"" | "saved" | "failed" | "guardian">("");
  const [confirming, setConfirming] = useState<string | undefined>(undefined);
  const id = useId();
  const choices = consents.purposes.filter(switchable);
  const fixed = consents.purposes.filter((p) => !switchable(p));

  const change = (purpose: string, on: boolean) => {
    setSaid("");
    setConfirming(undefined);
    consents.set(purpose, on, { language }).then(
      () => setSaid("saved"),
      (err: unknown) => setSaid(forGuardian(err) ? "guardian" : "failed"),
    );
  };

  return (
    <Section heading={l.consentsHeading} intro={l.consentsIntro} className="dpdp-consents">
      <LanguagePicker value={language} onChange={setLanguage} labels={l} />
      <Status loading={consents.loading && !consents.data} error={!consents.data && consents.error} labels={l} retry={consents.reload} />
      <ul className="dpdp-purposes">
        {choices.map((p, i) => {
          // A consent purpose in the notice's words (and language); a 7(a) use by its description.
          const item = p.basis === "consent" ? parts?.items.find((x) => x.purpose === p.purpose) : undefined;
          const name = item?.text ?? p.description ?? p.purpose;
          return (
            <li key={p.purpose} className="dpdp-purpose" data-state={p.active ? "on" : "off"}>
              <div className="dpdp-purpose-text">
                <span id={`${id}-${i}`} className="dpdp-purpose-name">{name}</span>
                {item?.data && <span id={`${id}-${i}-data`} className="dpdp-purpose-data">{item.data}</span>}
                {confirming === p.purpose && (
                  <span className="dpdp-confirm" role="alertdialog" aria-labelledby={`${id}-${i}-confirm`}>
                    <span id={`${id}-${i}-confirm`}>{l.confirmObjection(name)}</span>
                    <span className="dpdp-confirm-actions">
                      <button type="button" className="dpdp-link-button" onClick={() => change(p.purpose, false)}>{l.confirm}</button>
                      <button type="button" className="dpdp-link-button" onClick={() => setConfirming(undefined)}>{l.cancel}</button>
                    </span>
                  </span>
                )}
              </div>
              <Switch
                on={p.active}
                disabled={consents.saving.has(p.purpose)}
                labelledBy={`${id}-${i}`}
                {...(item?.data ? { describedBy: `${id}-${i}-data` } : {})}
                onChange={(on) => (p.basis === "legitimate-use" && !on ? setConfirming(p.purpose) : change(p.purpose, on))}
              />
            </li>
          );
        })}
      </ul>
      {parts && (
        <details className="dpdp-notice-full" lang={language}>
          <summary>{l.readNotice}</summary>
          <p className="dpdp-title">{parts.title}</p>
          {[...parts.intro, ...parts.items.map((x) => `${x.text}. ${x.data}`), ...parts.footer].map((line, k) => (
            <p key={k}><Linkified text={line} /></p>
          ))}
        </details>
      )}
      {fixed.length > 0 && (
        <div className="dpdp-always-on">
          <p>{l.alwaysOnIntro}</p>
          <ul>
            {fixed.map((p) => (
              <li key={p.purpose}>{p.description ?? p.purpose}</li>
            ))}
          </ul>
        </div>
      )}
      <p className={cx("dpdp-live", (said === "failed" || said === "guardian") && "dpdp-error")} role="status" aria-live="polite">
        {said === "saved" ? l.saved : said === "failed" ? l.notSaved : said === "guardian" ? l.guardianRequired : ""}
      </p>
    </Section>
  );
}

/** What you hold about the person and who you share it with (Section 11), with a download. */
export function MyData({ labels }: { labels?: Partial<Labels> }) {
  const l = { ...DEFAULT_LABELS, ...labels };
  const summary = useMyData();
  const s = summary.data;
  const held = s?.data.filter((t) => t.rows.length > 0) ?? [];
  function download() {
    if (!s || typeof URL.createObjectURL !== "function") return;
    const url = URL.createObjectURL(new Blob([JSON.stringify(s, null, 2)], { type: "application/json" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = "my-data.json";
    a.click();
    // Revoked later: some browsers (Firefox, Safari) cancel the download if it's revoked at once.
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  }
  return (
    <Section heading={l.dataHeading} intro={l.dataIntro} className="dpdp-data">
      <Status loading={summary.loading && !s} error={!s && summary.error} labels={l} retry={summary.reload} />
      {s && (
        <>
          {held.length === 0 && !s.files?.length && <p>{l.noData}</p>}
          {held.map((t) => (
            <dl key={t.key} className="dpdp-table">
              {t.rows.map((row, r) =>
                Object.entries(row).map(([field, value]) => (
                  <div key={`${r}-${field}`} className="dpdp-row">
                    <dt>{fieldLabel(t.fields, field)}</dt>
                    <dd>{show(value)}</dd>
                  </div>
                )),
              )}
            </dl>
          ))}
          {s.files && s.files.length > 0 && (
            <dl className="dpdp-table">
              {s.files.map((f) => (
                <div key={f.key} className="dpdp-row">
                  <dt>{f.label ?? fieldLabel([], f.key)}</dt>
                  <dd>{l.fileCount(f.files.length)}</dd>
                </div>
              ))}
            </dl>
          )}
          <h3 className="dpdp-subheading">{l.sharedWith}</h3>
          {s.sharedWith.length === 0 ? (
            <p>{l.sharedWithNobody}</p>
          ) : (
            <ul className="dpdp-shared">
              {s.sharedWith.map((p) => (
                <li key={p.name}>
                  {p.description ?? p.name}
                  {p.countries?.length ? ` (${p.countries.join(", ")})` : ""}
                </li>
              ))}
            </ul>
          )}
          <button type="button" className="dpdp-button" onClick={download}>
            {l.download}
          </button>
        </>
      )}
    </Section>
  );
}

/** The person's rights requests, and a form to make one; the acknowledgement shows once it's sent. */
export function Requests({ labels, types = ["access", "correction", "erasure", "grievance"] }: { labels?: Partial<Labels>; types?: RequestType[] }) {
  const l = { ...DEFAULT_LABELS, ...labels };
  const requests = useRequests();
  const [type, setType] = useState<RequestType>(types[0] ?? "access");
  const [details, setDetails] = useState("");
  const [ack, setAck] = useState("");
  const [state, setState] = useState<"idle" | "saving" | "failed">("idle");
  const id = useId();
  const date = new Intl.DateTimeFormat(l.locale, { dateStyle: "medium", timeZone: "Asia/Kolkata" });

  async function submit(e: FormEvent) {
    e.preventDefault();
    setState("saving");
    try {
      const answer = await requests.open(type, details.trim() ? { note: details.trim() } : undefined);
      setAck(answer.acknowledgement.text);
      setDetails("");
      setState("idle");
    } catch {
      setState("failed");
    }
  }

  return (
    <Section heading={l.requestsHeading} intro={l.requestsIntro} className="dpdp-requests">
      <form className="dpdp-form" onSubmit={submit}>
        <label htmlFor={`${id}-type`}>{l.requestType}</label>
        <select id={`${id}-type`} value={type} onChange={(e) => setType(e.target.value as RequestType)}>
          {types.map((t) => (
            <option key={t} value={t}>{l.requestTypes[t]}</option>
          ))}
        </select>
        <label htmlFor={`${id}-details`}>{l.requestDetails}</label>
        <textarea id={`${id}-details`} value={details} rows={3} maxLength={2000} onChange={(e) => setDetails(e.target.value)} />
        <button type="submit" className="dpdp-button" disabled={state === "saving"}>
          {l.sendRequest}
        </button>
      </form>
      <p className={cx("dpdp-live", state === "failed" && "dpdp-error")} role="status" aria-live="polite">
        {state === "failed" ? l.notSaved : ack}
      </p>
      <Status loading={requests.loading && !requests.data} error={!requests.data && requests.error} labels={l} retry={requests.reload} />
      {requests.data && requests.requests.length === 0 && <p>{l.noRequests}</p>}
      <ul className="dpdp-request-list">
        {[...requests.requests].reverse().map((r) => (
          <li key={r.id} className="dpdp-request" data-state={r.status}>
            <span className="dpdp-request-type">{l.requestTypes[r.type]}</span>
            <span className="dpdp-request-status">{l.statuses[r.status]}</span>
            <span className="dpdp-request-dates">
              {l.opened} {date.format(new Date(r.openedAt))}
              {r.status === "open" ? ` · ${l.due} ${date.format(new Date(r.dueAt))}` : ""}
            </span>
            <span className="dpdp-request-ref">{r.id}</span>
          </li>
        ))}
      </ul>
    </Section>
  );
}

/** The person's nominees (Section 14, Rule 14(4)): add and remove. */
export function Nominees({ labels }: { labels?: Partial<Labels> }) {
  const l = { ...DEFAULT_LABELS, ...labels };
  const nominees = useNominees();
  const [form, setForm] = useState({ name: "", contact: "", relation: "" });
  const [state, setState] = useState<"idle" | "saving" | "failed">("idle");
  const id = useId();

  async function submit(e: FormEvent) {
    e.preventDefault();
    setState("saving");
    try {
      await nominees.nominate({ name: form.name.trim(), contact: form.contact.trim(), ...(form.relation.trim() ? { relation: form.relation.trim() } : {}) });
      setForm({ name: "", contact: "", relation: "" });
      setState("idle");
    } catch {
      setState("failed");
    }
  }

  return (
    <Section heading={l.nomineesHeading} intro={l.nomineesIntro} className="dpdp-nominees">
      <Status loading={nominees.loading && !nominees.data} error={!nominees.data && nominees.error} labels={l} retry={nominees.reload} />
      {nominees.data && nominees.nominees.length === 0 && <p>{l.noNominees}</p>}
      <ul className="dpdp-nominee-list">
        {nominees.nominees.map((n) => (
          <li key={n.id} className="dpdp-nominee">
            <span>
              {n.name}
              {n.relation ? ` (${n.relation})` : ""} · {n.contact}
            </span>
            <button type="button" className="dpdp-link-button" onClick={() => nominees.revoke(n.id).catch(() => setState("failed"))} aria-label={`${l.remove} ${n.name}`}>
              {l.remove}
            </button>
          </li>
        ))}
      </ul>
      <form className="dpdp-form" onSubmit={submit}>
        {(["name", "contact", "relation"] as const).map((k) => (
          <div key={k} className="dpdp-field">
            <label htmlFor={`${id}-${k}`}>{k === "name" ? l.nomineeName : k === "contact" ? l.nomineeContact : l.nomineeRelation}</label>
            <input id={`${id}-${k}`} value={form[k]} required={k !== "relation"} maxLength={200} onChange={(e) => setForm({ ...form, [k]: e.target.value })} />
          </div>
        ))}
        <button type="submit" className="dpdp-button" disabled={state === "saving"}>
          {l.addNominee}
        </button>
      </form>
      <p className={cx("dpdp-live", state === "failed" && "dpdp-error")} role="status" aria-live="polite">
        {state === "failed" ? l.notSaved : ""}
      </p>
    </Section>
  );
}

/** How to make a request, what identifies the person, and answer times (Rule 14(1), (3)). */
export function HowToReachUs({ labels }: { labels?: Partial<Labels> }) {
  const l = { ...DEFAULT_LABELS, ...labels };
  const rights = useRights();
  const r = rights.data;
  return (
    <Section heading={l.contactHeading} className="dpdp-contact">
      <Status loading={rights.loading && !r} error={!r && rights.error} labels={l} retry={rights.reload} />
      {r && (
        <dl className="dpdp-table">
          {r.how && (
            <div className="dpdp-row">
              <dt>{l.howToAsk}</dt>
              <dd><Linkified text={r.how} /></dd>
            </div>
          )}
          {r.contact && (
            <div className="dpdp-row">
              <dt>{l.contact}</dt>
              <dd><Linkified text={r.contact} /></dd>
            </div>
          )}
          {r.identifiers.length > 0 && (
            <div className="dpdp-row">
              <dt>{l.identifiers}</dt>
              <dd>{r.identifiers.join(", ")}</dd>
            </div>
          )}
          <div className="dpdp-row">
            <dt>{l.answerTimes}</dt>
            <dd>
              <ul>
                {(["access", "correction", "erasure", "grievance"] as const).map((t) => (
                  <li key={t}>
                    {t === "grievance" ? l.grievances : l.requestTypes[t]}: {answerTime(l, r.responseWithin[t])}
                  </li>
                ))}
              </ul>
            </dd>
          </div>
        </dl>
      )}
    </Section>
  );
}

export type PrivacyCentreSection = "consents" | "data" | "requests" | "nominees" | "contact";

export interface PrivacyCentreProps {
  /** The notice language to start in for the consent choices. Default English. */
  language?: NoticeLanguage;
  /** Which parts to show, in order. Default all five. */
  sections?: PrivacyCentreSection[];
  labels?: Partial<Labels>;
  className?: string;
}

/** The whole privacy centre: choices, data, requests, nominees and how to reach you. Each part is also exported on its own. */
export function PrivacyCentre({ sections = ["consents", "data", "requests", "nominees", "contact"], labels, className, language }: PrivacyCentreProps) {
  const parts: Record<PrivacyCentreSection, ReactNode> = {
    consents: <ConsentSettings key="consents" {...(labels ? { labels } : {})} {...(language ? { language } : {})} />,
    data: <MyData key="data" {...(labels ? { labels } : {})} />,
    requests: <Requests key="requests" {...(labels ? { labels } : {})} />,
    nominees: <Nominees key="nominees" {...(labels ? { labels } : {})} />,
    contact: <HowToReachUs key="contact" {...(labels ? { labels } : {})} />,
  };
  return <div className={cx("dpdp-centre", className)}>{sections.map((s) => parts[s])}</div>;
}

export interface AgeQuestionProps {
  /**
   * Ask a person under 18 for their date of birth, to know when they turn 18. Only that day is sent.
   * Default true. Without it, a child stays recorded as a child until you record otherwise with
   * `guardians.setAge()` on the server.
   */
  askBirthDate?: boolean;
  /** Called once the answer is recorded. */
  onDone?(answer: { status: "child" | "adult"; adultOn?: string }): void;
  labels?: Partial<Labels>;
  className?: string;
}

/**
 * Asks whether the person is 18 or over (Section 2(f)), with both answers alike, and records it as
 * self-declared. Someone under 18 can give their date of birth; only the day they turn 18 leaves
 * the device. A person recorded as a child can't answer that they are an adult.
 */
export function AgeQuestion({ askBirthDate = true, onDone, labels, className }: AgeQuestionProps) {
  const l = { ...DEFAULT_LABELS, ...labels };
  const age = useAge();
  const [step, setStep] = useState<"ask" | "birth" | "invalid" | "saving" | "done" | "failed" | "locked">("ask");
  const [birth, setBirth] = useState("");
  const [answer, setAnswer] = useState<"child" | "adult">("adult");
  const id = useId();

  async function send(status: "child" | "adult", adultOn?: string) {
    setAnswer(status);
    setStep("saving");
    try {
      await age.declare({ status, ...(adultOn ? { adultOn } : {}) });
      setStep("done");
      onDone?.({ status, ...(adultOn ? { adultOn } : {}) });
    } catch (err) {
      setStep(err instanceof DpdpClientError && err.code === "age-status-locked" ? "locked" : "failed");
    }
  }

  function under(e?: FormEvent) {
    e?.preventDefault();
    if (step === "birth" || step === "invalid") {
      // Asked for a date of birth: a real one in the past, or nothing is sent.
      const adultOn = birthOk(birth) ? adultOnFrom(birth) : undefined;
      if (!adultOn) return setStep("invalid");
      // A birth date 18 or more years ago answers the question the other way.
      return adultOn <= todayInIndia() ? send("adult") : send("child", adultOn);
    }
    return send("child");
  }

  return (
    <section className={cx("dpdp-notice", "dpdp-age", className)} aria-labelledby={`${id}-q`} data-state={step}>
      <h2 id={`${id}-q`} className="dpdp-title">{l.ageQuestion}</h2>
      {step === "done" ? (
        <p className="dpdp-live" role="status">{answer === "child" ? l.ageChildDone : l.ageAdultDone}</p>
      ) : step === "birth" || step === "invalid" ? (
        <form className="dpdp-form" onSubmit={under} noValidate>
          <label htmlFor={`${id}-birth`}>{l.ageBirthDate}</label>
          <input
            id={`${id}-birth`}
            type="date"
            value={birth}
            max={todayInIndia()}
            required
            aria-invalid={step === "invalid"}
            aria-describedby={`${id}-hint${step === "invalid" ? ` ${id}-error` : ""}`}
            // It replaces the button that had focus, so focus moves here rather than to the page.
            autoFocus
            onChange={(e) => setBirth(e.target.value)}
          />
          <p id={`${id}-hint`} className="dpdp-section-intro">{l.ageBirthDateHint}</p>
          {step === "invalid" && (
            <p id={`${id}-error`} className="dpdp-error" role="alert">{l.ageBirthDateInvalid}</p>
          )}
          <button type="submit" className="dpdp-button">{l.continue}</button>
        </form>
      ) : (
        <div className="dpdp-actions">
          <button type="button" className="dpdp-button" disabled={step === "saving"} onClick={() => send("adult")}>
            {l.ageAdult}
          </button>
          <button type="button" className="dpdp-button" disabled={step === "saving"} onClick={() => (askBirthDate ? setStep("birth") : under())}>
            {l.ageChild}
          </button>
        </div>
      )}
      {(step === "failed" || step === "locked") && (
        <p className="dpdp-error" role="alert">{step === "locked" ? l.guardianRequired : l.notSaved}</p>
      )}
    </section>
  );
}

/** What `renderVerification` gets: the ward, and `verify` to send the details your check needs. */
export interface VerificationProps<P extends string = string> {
  ward: Ward<P>;
  /** Send the details to your `verifyGuardian` check. Resolves once confirmed; rejects if not. */
  verify(details: Record<string, unknown>): Promise<void>;
  /** Whether the last attempt failed. The component also shows `guardianCheckFailed`. */
  failed: boolean;
  /** Whether an attempt is on its way. */
  busy: boolean;
}

export interface GuardianConsentProps<P extends string = string> {
  /** The ward's id, from `useWards()`. */
  ward: string;
  /** How to name them in the heading, e.g. their first name. Default: the id. */
  wardName?: string;
  /**
   * Your form for the check of the guardian, e.g. a "Verify with DigiLocker" button. Shown until the
   * check succeeds. Without it, only the explanation shows.
   */
  renderVerification?(props: VerificationProps<P>): ReactNode;
  language?: NoticeLanguage;
  onDone?(result: { granted: P[]; language: NoticeLanguage }): void;
  labels?: Partial<Labels>;
  className?: string;
}

/**
 * A parent or guardian makes a ward's consent choices (Section 9(1)). First their check runs (Rule 10
 * for a parent: that they are an identifiable adult; Rule 11 for the lawful guardian of an adult with
 * disability), through your `renderVerification` form. Then the consent notice, as `<ConsentNotice>`
 * shows it, with purposes refused for children left out. Nothing here says the check proves they are
 * the parent.
 */
export function GuardianConsent<P extends string = string>({ ward: wardId, wardName, renderVerification, language, onDone, labels, className }: GuardianConsentProps<P>) {
  const l = { ...DEFAULT_LABELS, ...labels };
  const wards = useWards<P>();
  const ward = wards.wards.find((w) => w.subjectId === wardId);
  const [check, setCheck] = useState<"idle" | "busy" | "failed" | "done">("idle");
  const id = useId();
  const confirmed = useRef<HTMLParagraphElement>(null);
  // The form that had focus goes once the check succeeds: move focus to the confirmation instead.
  useEffect(() => {
    if (check === "done" && ward?.verified) confirmed.current?.focus();
  }, [check, ward?.verified]);

  const verify = async (details: Record<string, unknown>) => {
    setCheck("busy");
    try {
      await wards.verify(wardId, details);
      setCheck("done");
    } catch (err) {
      setCheck("failed");
      throw err;
    }
  };

  return (
    <section className={cx("dpdp-centre", "dpdp-guardian", className)} aria-labelledby={id} data-state={ward?.verified ? "verified" : "unverified"}>
      <h2 id={id} className="dpdp-heading">{l.choicesFor(wardName ?? wardId)}</h2>
      <Status loading={wards.loading && !wards.data} error={!wards.data && wards.error} labels={l} retry={wards.reload} />
      {wards.data && !ward && <p>{l.noWards}</p>}
      {ward && !ward.verified && (
        <div className="dpdp-check">
          <p className="dpdp-section-intro">{l.guardianCheck(ward.kind)}</p>
          {renderVerification?.({ ward, verify, failed: check === "failed", busy: check === "busy" })}
          {check === "failed" && <p className="dpdp-error" role="alert">{l.guardianCheckFailed}</p>}
        </div>
      )}
      {ward?.verified && (
        <>
          <p ref={confirmed} tabIndex={-1} className="dpdp-live" role="status">{l.guardianCheckDone}</p>
          <ConsentNotice<P> key={ward.consents.join(",")} ward={ward} {...(language ? { language } : {})} {...(onDone ? { onDone } : {})} labels={l} />
        </>
      )}
    </section>
  );
}
