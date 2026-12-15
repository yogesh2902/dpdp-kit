// The words the ready-made screens use, shared by dpdp-kit/react and dpdp-kit/react-native.
import type { PersonRequest } from "../http.js";
import type { RequestType } from "../records.js";

/** Every piece of text the components show, besides the notice itself (which comes from the server, in the person's language). */
export interface Labels {
  /** For dates: a BCP 47 locale. Default `"en-IN"`. */
  locale: string;
  loading: string;
  failed: string;
  retry: string;
  saved: string;
  notSaved: string;
  language: string;
  acceptSelected: string;
  rejectAll: string;
  continue: string;
  consentsHeading: string;
  consentsIntro: string;
  alwaysOn: string;
  alwaysOnIntro: string;
  /** The link that opens the full privacy notice next to the choices. */
  readNotice: string;
  /** Asked before an objection to a Section 7(a) use takes effect. */
  confirmObjection: (use: string) => string;
  confirm: string;
  cancel: string;
  dataHeading: string;
  dataIntro: string;
  noData: string;
  /** How many files you hold, e.g. "3 files". */
  fileCount: (count: number) => string;
  sharedWith: string;
  sharedWithNobody: string;
  download: string;
  requestsHeading: string;
  requestsIntro: string;
  requestType: string;
  requestDetails: string;
  sendRequest: string;
  noRequests: string;
  requestTypes: Record<RequestType, string>;
  statuses: Record<PersonRequest["status"], string>;
  opened: string;
  due: string;
  nomineesHeading: string;
  nomineesIntro: string;
  noNominees: string;
  nomineeName: string;
  nomineeContact: string;
  nomineeRelation: string;
  addNominee: string;
  remove: string;
  contactHeading: string;
  howToAsk: string;
  contact: string;
  identifiers: string;
  answerTimes: string;
  days: (n: number) => string;
  grievances: string;
  /** `<AgeQuestion>`: the question, and the two answers. */
  ageQuestion: string;
  ageAdult: string;
  ageChild: string;
  /** Asked of someone under 18, to work out when they turn 18. Only that day is sent. */
  ageBirthDate: string;
  ageBirthDateHint: string;
  /** Shown when the date of birth is empty, not a real date, or in the future. No example format: the web field shows the person's own. */
  ageBirthDateInvalid: string;
  /** Shown after someone says they are under 18. */
  ageChildDone: string;
  ageAdultDone: string;
  /** Shown to a child where they can't choose for themselves. */
  guardianRequired: string;
  /** `<GuardianConsent>` and the wards list. */
  wardsHeading: string;
  wardsIntro: string;
  noWards: string;
  /** Heading of the choices made for one ward; `name` is what you pass as `wardName`, or their id. */
  choicesFor: (name: string) => string;
  /** Why the guardian is checked before they can choose. Never says the check proves they are the parent. */
  guardianCheck: (kind: "parent" | "lawful-guardian") => string;
  guardianCheckDone: string;
  guardianCheckFailed: string;
  checkDetails: string;
  /** Purposes nobody can turn on for a child (Section 9(3)). */
  refusedForChildren: string;
}

export const DEFAULT_LABELS: Labels = {
  locale: "en-IN",
  loading: "Loading…",
  failed: "Couldn't load this.",
  retry: "Try again",
  saved: "Saved.",
  notSaved: "Couldn't save that change. Please try again.",
  language: "Language",
  acceptSelected: "Accept selected",
  rejectAll: "Reject all",
  continue: "Continue",
  consentsHeading: "Your choices",
  consentsIntro: "Turn each use on or off. You can change your mind at any time.",
  alwaysOn: "Needed to provide the service",
  alwaysOnIntro: "We use your data for these without asking, as the law allows:",
  readNotice: "Read the privacy notice",
  confirmObjection: (use) => `Stop using your data for "${use}"? Anything we hold only for this will be erased, and some things may stop working.`,
  confirm: "Yes, stop",
  cancel: "Cancel",
  dataHeading: "Your data",
  dataIntro: "What we hold about you, and who we share it with.",
  noData: "We hold no personal data about you.",
  fileCount: (count) => (count === 1 ? "1 file" : `${count} files`),
  sharedWith: "Shared with",
  sharedWithNobody: "We don't share your data with anyone.",
  download: "Download a copy",
  requestsHeading: "Your requests",
  requestsIntro: "Ask for a copy, a correction or erasure of your data, or raise a complaint.",
  requestType: "What do you need?",
  requestDetails: "Details (optional)",
  sendRequest: "Send request",
  noRequests: "You haven't made any requests.",
  requestTypes: {
    access: "A summary of my data",
    correction: "Correct or update my data",
    erasure: "Erase my data",
    grievance: "A complaint",
    nomination: "A nominee",
  },
  statuses: { open: "Open", resolved: "Answered", rejected: "Declined" },
  opened: "Made",
  due: "Answer due",
  nomineesHeading: "Your nominee",
  nomineesIntro: "Someone who may use these rights for you if you die or can no longer act yourself.",
  noNominees: "You haven't named anyone.",
  nomineeName: "Name",
  nomineeContact: "Email or phone",
  nomineeRelation: "Relation (optional)",
  addNominee: "Add nominee",
  remove: "Remove",
  contactHeading: "How to reach us",
  howToAsk: "To make a request",
  contact: "Data Protection Officer",
  identifiers: "To identify you, we ask for",
  answerTimes: "We answer",
  days: (n) => `within ${n} day${n === 1 ? "" : "s"}`,
  grievances: "Complaints",
  ageQuestion: "Are you 18 or over?",
  ageAdult: "Yes, I'm 18 or over",
  ageChild: "No, I'm under 18",
  ageBirthDate: "Your date of birth",
  ageBirthDateHint: "We only keep the day you turn 18.",
  ageBirthDateInvalid: "Enter your date of birth. It must be a date in the past.",
  ageChildDone: "Thanks. A parent or guardian will make some choices for you.",
  ageAdultDone: "Thanks.",
  guardianRequired: "A parent or guardian makes this choice for you.",
  wardsHeading: "People you choose for",
  wardsIntro: "As their parent or guardian, you make their privacy choices until they can make their own.",
  noWards: "Nobody is linked to you.",
  choicesFor: (name) => `Choices for ${name}`,
  guardianCheck: (kind) =>
    kind === "parent"
      ? "Before you choose for them, we need to confirm that you're an adult."
      : "Before you choose for them, we need to see the order that appointed you as their guardian.",
  guardianCheckDone: "Your details are confirmed.",
  guardianCheckFailed: "We couldn't confirm your details. Please check them and try again.",
  checkDetails: "Confirm my details",
  refusedForChildren: "Not available to children, whatever anyone agrees: tracking, behaviour monitoring and targeted advertising.",
};
