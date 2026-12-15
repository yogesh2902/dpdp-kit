import { describe, expect, it, vi } from "vitest";
import { createDpdp, defineConfig, memoryData, memoryStore } from "../src/index.js";
import { config } from "./fixtures/config.js";

const DAY = 24 * 60 * 60 * 1000;
const START = Date.parse("2026-11-17T10:00:00.000Z");

function setup(use = config as Parameters<typeof createDpdp>[0]["config"]) {
  let t = START;
  const store = memoryStore();
  const data = memoryData({
    users: [{ id: "u1", phone: "98xxxxxx01", name: "Asha", interests: "cricket" }],
    orders: [{ id: "o1", user_id: "u1", address: "12 MG Road", gift_note: "Happy birthday" }],
    analytics_events: [{ id: "e1", user_id: "u1", device: "Pixel 9" }],
  });
  const posthog = { stop: vi.fn(), erase: vi.fn() };
  const msg91 = { stop: vi.fn(), erase: vi.fn() };
  const dpdp = createDpdp({ config: use, store, data, processors: { posthog, msg91 } as never, now: () => new Date(t) });
  return { dpdp, store, data, posthog, msg91, advance: (days: number) => void (t += days * DAY), iso: (days: number) => new Date(START + days * DAY).toISOString() };
}

describe("consenting again before the erasure is due", () => {
  it("keeps the data, and doesn't tell the processor to erase it", async () => {
    const { dpdp, data, posthog, advance } = setup();
    const granted = vi.fn();
    await dpdp.consent.grant("u1", ["analytics"]);
    await dpdp.consent.withdraw("u1", ["analytics"]);
    await dpdp.retention.run();
    expect(posthog.stop).toHaveBeenCalledOnce();

    advance(7);
    dpdp.on("consent.granted", granted);
    await dpdp.consent.grant("u1", ["analytics"]);
    await vi.waitFor(() => expect(granted).toHaveBeenCalledOnce());
    expect(granted.mock.calls[0]![0].cancelled.map((x: { kind: string }) => x.kind).sort()).toEqual(["erase-fields", "erase-fields", "processor-erase"]);

    advance(366);
    const report = await dpdp.retention.run();
    expect(report.done).toEqual([]);
    expect(data.tables.users![0]).toMatchObject({ interests: "cricket" });
    expect(data.tables.analytics_events![0]).toMatchObject({ device: "Pixel 9" });
    expect(posthog.erase).not.toHaveBeenCalled();
    expect((await dpdp.retention.tasks({ status: "cancelled" })).map((x) => x.note)).toEqual(Array(3).fill("The purpose applies again"));
  });

  it("a second withdrawal counts its own year", async () => {
    const { dpdp, data, advance, iso } = setup();
    await dpdp.consent.grant("u1", ["analytics"]);
    await dpdp.consent.withdraw("u1", ["analytics"]);
    advance(100);
    await dpdp.consent.grant("u1", ["analytics"]);
    advance(200);
    await dpdp.consent.withdraw("u1", ["analytics"]);

    const pending = (await dpdp.retention.tasks({ status: "pending" })).filter((x) => x.kind === "erase-fields");
    expect(pending.map((x) => x.dueAt)).toEqual([iso(665), iso(665)]);
    advance(100); // day 400: the first withdrawal's year has passed, the second's hasn't
    await dpdp.retention.run();
    expect(data.tables.users![0]).toMatchObject({ interests: "cricket" });
    advance(266);
    await dpdp.retention.run();
    expect(data.tables.users![0]).toMatchObject({ interests: null });
  });

  it("still erases what only the other withdrawn purpose needed", async () => {
    const { dpdp, data, posthog, msg91, advance } = setup();
    await dpdp.consent.grant("u1", ["analytics", "marketing_sms"]);
    await dpdp.consent.withdraw("u1", ["analytics", "marketing_sms"]);
    await dpdp.consent.grant("u1", ["marketing_sms"]);
    advance(366);
    await dpdp.retention.run();
    expect(data.tables.users![0]).toMatchObject({ interests: "cricket" }); // marketing_sms needs it
    expect(data.tables.analytics_events![0]).toMatchObject({ device: null }); // only analytics did
    expect(posthog.erase).toHaveBeenCalledOnce();
    expect(msg91.stop).not.toHaveBeenCalled(); // consent was back before it was told
    expect(msg91.erase).not.toHaveBeenCalled();
  });

  it("checks again when the task runs, for tasks an earlier version left behind", async () => {
    const { dpdp, store, data, advance } = setup();
    await dpdp.consent.grant("u1", ["analytics"]);
    await dpdp.consent.withdraw("u1", ["analytics"]);
    const left = await store.listTasks({ subjectId: "u1", status: "pending" });
    await dpdp.consent.grant("u1", ["analytics"]);
    for (const task of left) await store.updateTask(task); // as if grant() hadn't cancelled them
    advance(366);
    const report = await dpdp.retention.run();
    expect(report.done).toEqual([]);
    expect(report.cancelled).toHaveLength(left.length);
    expect(data.tables.analytics_events![0]).toMatchObject({ device: "Pixel 9" });
  });

  it("doesn't stop an account deletion or an erasure request", async () => {
    const { dpdp, data, advance } = setup();
    await dpdp.consent.grant("u1", ["analytics"]);
    await dpdp.erasure.deleteAccount("u1");
    advance(366);
    await dpdp.retention.run();
    expect(data.tables.users).toEqual([]);
    expect(data.tables.analytics_events).toEqual([]);
  });

  it("a hold that ends by deleting keeps rows another purpose still needs", async () => {
    const held = defineConfig({
      ...config,
      data: {
        ...config.data,
        orders: {
          table: "orders",
          subject: "user_id",
          fields: { address: { category: "contact", purposes: ["account"] }, gift_note: { category: "content", purposes: ["analytics"] } },
          legalHold: { reason: "GST records", keep: "8y", then: "delete" },
        },
      },
    });
    const { dpdp, data, advance } = setup(held as never);
    await dpdp.consent.grant("u1", ["analytics"]);
    await dpdp.consent.withdraw("u1", ["analytics"]);
    advance(8 * 365 + 1);
    await dpdp.retention.run();
    expect(data.tables.orders).toEqual([{ id: "o1", user_id: "u1", address: "12 MG Road", gift_note: null }]);
  });
});
