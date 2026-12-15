// A shop config and a provider wired to the real HTTP API, for the React tests.
import type { ReactNode } from "react";
import { createClient } from "../src/client.js";
import { createDpdp, defineConfig, memoryData, memoryFiles, memoryStore } from "../src/index.js";
import { createHandlers } from "../src/next.js";
import { DpdpProvider } from "../src/react/index.js";

export const config = defineConfig({
  fiduciary: { name: "Chai & Co", grievanceUrl: "https://chai.example/grievance", dpo: "privacy@chai.example" },
  purposes: {
    account: { basis: "legitimate-use", legitimateUse: "7(i)", retain: "while-active" },
    receipts: { basis: "legitimate-use", legitimateUse: "7(a)", retain: "while-active", description: "SMS receipts" },
    offers: { basis: "consent", retain: { afterWithdrawal: "0d" }, description: "Offers by SMS" },
  },
  data: {
    users: {
      table: "users",
      subject: "id",
      fields: {
        name: { category: "identity", purposes: ["account"], label: "Name" },
        phone: { category: "contact", purposes: ["account", "receipts", "offers"], label: "Mobile number" },
      },
    },
  },
  processors: { msg91: { purposes: ["offers"], contract: "DPA", countries: ["IN"] } },
  notice: {
    links: { website: "https://chai.example/privacy", withdraw: "Settings → Privacy", rights: "https://chai.example/privacy" },
    translations: {
      hi: {
        purposes: { offers: "एसएमएस से ऑफ़र" },
        fields: { "users.phone": "मोबाइल नंबर" },
        wording: {
          title: "{fiduciary} की गोपनीयता सूचना",
          introConsent: "हम आपकी सहमति से यह डेटा उपयोग करना चाहते हैं:",
          introExisting: "आपने पहले सहमति दी थी, इसलिए हम यह डेटा उपयोग करते हैं:",
          data: "डेटा: {data}",
          withdraw: "सहमति वापस लेने के लिए: {withdraw}",
          rights: "अपने अधिकारों के लिए: {rights}",
          contact: "संपर्क: {contact}",
          complaint: "आप डेटा संरक्षण बोर्ड से शिकायत कर सकते हैं।",
          complaintWithLink: "आप डेटा संरक्षण बोर्ड से शिकायत कर सकते हैं: {complaint}",
          website: "वेबसाइट: {website}",
        },
      },
    },
  },
  rights: { how: "Settings → Privacy" },
  minimumRetention: "1y",
  security: { accessControl: "SSO", backups: "Daily", measures: "Training" },
});
export type Purpose = keyof typeof config.purposes;

/**
 * A provider whose client reaches the real API as u1; `hold` delays every answer, `holdNextWrite`
 * only the next write, and `refuse` turns writes away. `avatars` adds a bucket with these files.
 */
export function setup({ avatars }: { avatars?: string[] } = {}) {
  const withFiles = avatars
    ? { config: { ...config, files: { avatars: { bucket: "avatars", path: "{subjectId}/", category: "content", label: "Profile pictures", purposes: ["account" as const] } } }, files: memoryFiles({ avatars }) }
    : {};
  const dpdp = createDpdp({ config, ...withFiles, store: memoryStore(), data: memoryData({ users: [{ id: "u1", name: "Asha", phone: "98xxxxxx01" }] }) });
  const control = { refuse: false, hold: undefined as Promise<void> | undefined, holdNextWrite: undefined as Promise<void> | undefined, calls: [] as string[] };
  const handlers = createHandlers(dpdp, { base: "/privacy", subject: () => "u1", limitWrites: () => !control.refuse });
  const client = createClient({
    base: "http://shop.test/privacy",
    fetch: (async (url: string, init?: RequestInit) => {
      const req = new Request(url, init);
      control.calls.push(`${req.method} ${new URL(req.url).pathname}${new URL(req.url).search}`);
      if (control.hold) await control.hold;
      if (req.method !== "GET" && control.holdNextWrite) {
        const wait = control.holdNextWrite;
        control.holdNextWrite = undefined;
        await wait;
      }
      return handlers[req.method as "GET" | "POST" | "DELETE"](req);
    }) as typeof fetch,
  });
  const wrapper = ({ children }: { children: ReactNode }) => <DpdpProvider client={client}>{children}</DpdpProvider>;
  return { dpdp, control, wrapper };
}

/** The same shop with children's data on: offers need a parent, analytics is refused for children. */
export const childConfig = defineConfig({
  ...config,
  purposes: {
    ...config.purposes,
    offers: { ...config.purposes.offers, tracking: false },
    analytics: { basis: "consent", retain: { afterWithdrawal: "0d" }, description: "App analytics", tracking: "behavioural-monitoring" },
  },
  data: { ...config.data, events: { table: "events", subject: "user_id", fields: { device: { category: "device", purposes: ["analytics"], label: "Device" } } } },
  notice: { links: config.notice!.links },
  children: {},
});

/**
 * A provider for the children's screens, signed in as `as.user` (change it between renders). The
 * guardian check accepts `{ token: "ok" }`.
 */
export function setupChildren() {
  const dpdp = createDpdp({
    config: childConfig,
    store: memoryStore(),
    verifyGuardian: ({ details }) => (details.token === "ok" ? { ok: true, method: "virtual-token", ref: "dl-1" } : { ok: false, reason: "no" }),
  });
  const as = { user: "mum" };
  const handlers = createHandlers(dpdp, { base: "/privacy", subject: () => as.user });
  const client = createClient({
    base: "http://shop.test/privacy",
    fetch: (async (url: string, init?: RequestInit) => {
      const req = new Request(url, init);
      return handlers[req.method as "GET" | "POST" | "DELETE"](req);
    }) as typeof fetch,
  });
  const wrapper = ({ children }: { children: ReactNode }) => <DpdpProvider client={client}>{children}</DpdpProvider>;
  return { dpdp, as, client, wrapper };
}
