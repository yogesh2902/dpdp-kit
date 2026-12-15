import { describe, expect, it, vi } from "vitest";
import { formatEvidence, staticEvidence } from "../src/evidence.js";
import { audit, buildNotice, createDpdp, type DpdpConfig, defineConfig, memoryData, memoryFiles, memoryStore, planErasure, safeguardsReport } from "../src/index.js";
import { s3Files } from "../src/s3.js";
import { type SupabaseLike, supabaseFiles } from "../src/supabase.js";

const DAY = 24 * 60 * 60 * 1000;
const config = defineConfig({
  fiduciary: { name: "Spots", dpo: "Asha, privacy@spots.example" },
  purposes: {
    account: { basis: "legitimate-use", legitimateUse: "7(a)", retain: "while-active" },
    gallery: { basis: "consent", retain: { afterWithdrawal: "7d" }, description: "Show your photos in the gallery" },
  },
  data: { users: { table: "users", subject: "id", fields: { name: { category: "identity", purposes: ["account"], label: "Name" } } } },
  files: {
    avatars: { bucket: "avatars", path: "{subjectId}/", category: "content", label: "Profile picture", purposes: ["account"] },
    photos: { bucket: "photos", path: "users/{subjectId}/gallery/", category: "content", label: "Photos you upload", purposes: ["gallery"] },
    invoices: { bucket: "docs", path: "{subjectId}/", category: "financial", label: "Invoices", purposes: ["account"], legalHold: { reason: "GST records", keep: "8y" } },
  },
  notice: { links: { website: "https://spots.example", withdraw: "Settings", rights: "Settings" } },
});

function setup(options: { files?: boolean } = {}) {
  let t = Date.parse("2026-12-15T10:00:00.000Z");
  const files = memoryFiles({
    avatars: ["1/me.jpg", "10/me.jpg", "11/me.jpg"],
    photos: ["users/1/gallery/a.jpg", "users/1/gallery/2026/b.jpg", "users/1/other.txt", "users/10/gallery/c.jpg"],
    docs: ["1/inv-1.pdf"],
  });
  const dpdp = createDpdp({
    config,
    store: memoryStore(),
    data: memoryData({ users: [{ id: "1", name: "Asha" }] }),
    ...(options.files === false ? {} : { files }),
    now: () => new Date(t),
  });
  return { dpdp, files, advance: (days: number) => void (t += days * DAY) };
}

describe("files in object storage", () => {
  it("are deleted when consent for their only purpose is withdrawn, after its wait", async () => {
    const { dpdp, files, advance } = setup();
    await dpdp.consent.grant("1", ["gallery"]);
    const { erasure, tasks } = await dpdp.consent.withdraw("1", ["gallery"]);
    expect(erasure.files).toEqual([{ key: "photos", bucket: "photos", path: "users/{subjectId}/gallery/", action: "delete-files", after: "7d" }]);
    expect(tasks).toMatchObject([{ kind: "delete-files", table: "photos", dueAt: "2026-12-22T10:00:00.000Z" }]);
    await dpdp.retention.run();
    expect(files.buckets.photos).toHaveLength(4);
    advance(7);
    expect((await dpdp.retention.run()).done).toMatchObject([{ kind: "delete-files", affected: 2 }]);
    // Person 10's photos, and what's outside the folder, stay.
    expect(files.buckets.photos).toEqual(["users/1/other.txt", "users/10/gallery/c.jpg"]);
  });

  it("go with the account, except under a legal hold, and never take another person's", async () => {
    const { dpdp, files, advance } = setup();
    const { plan } = await dpdp.erasure.deleteAccount("1");
    expect(plan.files!.map((f) => [f.key, f.action])).toEqual([["avatars", "delete-files"], ["photos", "delete-files"], ["invoices", "hold"]]);
    advance(8);
    await dpdp.retention.run();
    expect(files.buckets.avatars).toEqual(["10/me.jpg", "11/me.jpg"]);
    expect(files.buckets.docs).toEqual(["1/inv-1.pdf"]);
    advance(8 * 365);
    await dpdp.retention.run();
    expect(files.buckets.docs).toEqual([]);
  });

  it("stay if consent is given again in time", async () => {
    const { dpdp, files, advance } = setup();
    await dpdp.consent.grant("1", ["gallery"]);
    await dpdp.consent.withdraw("1", ["gallery"]);
    await dpdp.consent.grant("1", ["gallery"]);
    advance(30);
    await dpdp.retention.run();
    expect(files.buckets.photos).toHaveLength(4);
  });

  it("fail loudly without file access, and for an id that could point at another folder", async () => {
    const without = setup({ files: false });
    await without.dpdp.erasure.deleteAccount("1");
    const report = await without.dpdp.retention.run();
    expect(report.failed.map((t) => t.lastError)).toEqual([expect.stringContaining("No file access configured")]);
    await expect(without.dpdp.rights.summary("1")).rejects.toMatchObject({ code: "no-data-access" });

    for (const id of ["1/..", "..", ".", "a/b", "a\\b", " "]) {
      const { dpdp, files, advance } = setup();
      const before = structuredClone(files.buckets);
      await dpdp.erasure.deleteAccount(id);
      advance(8);
      const run = await dpdp.retention.run();
      expect(run.failed.filter((t) => t.kind === "delete-files")).toHaveLength(2);
      expect(files.buckets).toEqual(before);
    }
  });

  it("show in the person's summary, the notice, the access log and the evidence report", async () => {
    const { dpdp } = setup();
    const summary = await dpdp.rights.summary("1");
    expect(summary.files).toMatchObject([
      { key: "avatars", label: "Profile picture", files: [{ path: "1/me.jpg" }] },
      { key: "photos", files: [{ path: "users/1/gallery/a.jpg" }, { path: "users/1/gallery/2026/b.jpg" }] },
      { key: "invoices", files: [{ path: "1/inv-1.pdf" }] },
    ]);
    expect(await dpdp.rights.summary("99")).not.toHaveProperty("files");
    expect(buildNotice(config).items).toMatchObject([{ purpose: "gallery", data: [{ label: "Photos you upload", fields: ["files.photos"] }] }]);

    const entry = await dpdp.access.log({ actor: "support:ravi", subjectId: "1", purpose: "gallery", fields: ["files.photos", "files.avatars"] });
    expect(entry).toMatchObject([{ fields: ["files.photos", "files.avatars"], outOfPurpose: ["files.avatars"] }]);
    const breach = await dpdp.breach.open({ description: "A bucket was public", fields: ["files.*"] });
    expect(breach.fields).toEqual(["files.avatars", "files.photos", "files.invoices"]);
    await expect(dpdp.breach.open({ description: "x", fields: ["files.nope"] })).rejects.toMatchObject({ code: "unknown-field" });

    expect(formatEvidence(staticEvidence(config))).toContain("users/{subjectId}/gallery/");
    const { files: _, ...plain } = config;
    expect(staticEvidence(plain)).not.toHaveProperty("files");
    expect(planErasure(plain, { subjectId: "1", reason: "account-deletion", ended: ["account"], remaining: [] })).not.toHaveProperty("files");
  });
});

describe("the audit of config.files", () => {
  const issues = (files: unknown) => audit({ ...config, files } as DpdpConfig<string>).filter((i) => i.path.startsWith("files."));
  const ok = { bucket: "b", path: "{subjectId}/", category: "content", purposes: ["account"], label: "x" };

  it("accepts folders that hold one person's files", () => {
    expect(issues({ a: ok, b: { ...ok, path: "users/{subjectId}/receipts/" }, c: { ...ok, bucket: "c" }, d: { ...ok, path: "u-{subjectId}/" } })).toEqual([]);
  });

  it.each(["{subjectId}", "avatars/", "", undefined, "/{subjectId}/", "../{subjectId}/", "a//{subjectId}/", "{subjectId}/avatar"])("refuses the path %s", (path) => {
    expect(issues({ a: { ...ok, path } })).toMatchObject([{ level: "error", code: "invalid-files", path: "files.a.path" }]);
  });

  it("refuses a folder inside another entry's", () => {
    expect(issues({ a: ok, b: { ...ok, path: "{subjectId}/receipts/" } })).toMatchObject([{ code: "overlapping-files", path: "files.b.path" }]);
    expect(issues({ b: { ...ok, path: "{subjectId}/receipts/" }, a: ok })).toMatchObject([{ code: "overlapping-files", path: "files.b.path" }]);
    expect(issues({ a: ok, b: ok })).toMatchObject([{ code: "overlapping-files", path: "files.b.path" }]);
  });

  it("checks the bucket, purposes, hold and protection", () => {
    expect(issues({ a: { ...ok, bucket: "" }, b: { ...ok, bucket: "b2", purposes: ["nope"] }, c: { ...ok, bucket: "c", legalHold: { reason: "x", keep: "8 years" } } }).map((i) => [i.code, i.path])).toEqual([
      ["invalid-files", "files.a.bucket"],
      ["unknown-purpose", "files.b.purposes"],
      ["invalid-duration", "files.c.legalHold.keep"],
    ]);
    const scans = { scans: { ...ok, category: "health" } };
    expect(issues(scans)).toMatchObject([{ code: "unprotected-high-risk-field", path: "files.scans.protect" }]);
    expect(safeguardsReport({ ...config, files: scans } as DpdpConfig<string>)[0]!.details.join()).toContain("files.scans: high-risk");
    expect(issues({ scans: { ...scans.scans, protect: "encrypted" } })).toEqual([]);
  });
});

/** Supabase Storage's behaviour: one folder level per list, folders with a null id, pages capped by the server. */
function fakeSupabase(paths: string[], options: { cap?: number; denied?: boolean } = {}) {
  const store = new Set(paths);
  const remove = vi.fn(async (list: string[]) => {
    if (!options.denied) for (const p of list) store.delete(p);
    return { data: options.denied ? [] : list, error: null };
  });
  const client: SupabaseLike = {
    storage: {
      getBucket: async () => ({ data: {}, error: null }),
      from: () => ({
        async list(folder, { limit, offset }) {
          const names = new Map<string, string | null>();
          for (const p of store) {
            if (!p.startsWith(`${folder}/`)) continue;
            const [name, ...rest] = p.slice(folder.length + 1).split("/");
            names.set(name!, rest.length > 0 ? null : p);
          }
          const all = [...names].sort(([a], [b]) => (a < b ? -1 : 1)).map(([name, id]) => ({ name, id, metadata: id ? { size: 3 } : null }));
          return { data: all.slice(offset, offset + Math.min(limit, options.cap ?? limit)), error: null };
        },
        remove,
      }),
    },
  };
  return { client, store, remove };
}

describe("supabaseFiles", () => {
  it("finds and deletes every file, in nested folders and across pages", async () => {
    const mine = [...Array.from({ length: 250 }, (_, i) => `1/p${i}.jpg`), "1/2026/12/a.jpg", "1/2026/b.jpg"];
    const { client, store, remove } = fakeSupabase([...mine, "10/x.jpg"], { cap: 40 });
    const files = supabaseFiles(client);
    expect((await files.list("b", "1/")).map((f) => f.path).sort()).toEqual([...mine].sort());
    expect(await files.deleteFolder("b", "1/")).toBe(252);
    expect([...store]).toEqual(["10/x.jpg"]);
    expect(Math.max(...remove.mock.calls.map(([l]) => l.length))).toBe(100);
    expect(await files.deleteFolder("b", "1/")).toBe(0);
  });

  it("throws when files are left, or Supabase reports an error", async () => {
    await expect(supabaseFiles(fakeSupabase(["1/a.jpg"], { denied: true }).client).deleteFolder("b", "1/")).rejects.toThrow("left 1 file(s)");
    const broken: SupabaseLike = { storage: { getBucket: async () => ({ data: {}, error: null }), from: () => ({ list: async () => ({ data: null, error: { message: "Timed out" } }), remove: async () => ({ data: [], error: null }) }) } };
    await expect(supabaseFiles(broken).deleteFolder("b", "1/")).rejects.toThrow("Timed out");
  });
});

describe("s3Files", () => {
  it("throws when S3 refuses to delete some, though it answers 200", async () => {
    const s3 = {
      listObjectsV2: async () => ({ Contents: [{ Key: "1/a" }] }),
      listObjectVersions: async () => ({ Versions: [{ Key: "1/a", VersionId: "v1" }] }),
      deleteObjects: async () => ({ Errors: [{ Key: "1/a", Code: "AccessDenied", Message: "object lock" }] }),
    };
    await expect(s3Files(s3).deleteFolder("b", "1/")).rejects.toThrow("AccessDenied object lock");
  });
});
