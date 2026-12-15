import { S3 } from "@aws-sdk/client-s3";
import { createClient } from "@supabase/supabase-js";
import { beforeAll, describe, expect, it } from "vitest";
import { createDpdp, defineConfig, memoryData, memoryStore } from "../src/index.js";
import { s3Files } from "../src/s3.js";
import { supabaseFiles } from "../src/supabase.js";

// The real AWS and Supabase clients against real servers: scripts/test-servers.sh storage.
const s3Url = process.env.DPDP_S3_URL;
const storageUrl = process.env.DPDP_STORAGE_URL;

const DAY = 24 * 60 * 60 * 1000;
const run = Date.now().toString(36);
const config = (bucket: string) =>
  defineConfig({
    fiduciary: { name: "Spots" },
    purposes: { photos: { basis: "consent", retain: { afterWithdrawal: "0d" } } },
    data: {},
    files: { photos: { bucket, path: "users/{subjectId}/", category: "content", purposes: ["photos"] } },
    minimumRetention: "1y",
  });

/** Withdraw, wait out the year, and let the retention runner delete the files. */
async function eraseThrough(files: ReturnType<typeof s3Files>, bucket: string, subjectId: string) {
  let t = Date.now();
  const dpdp = createDpdp({ config: config(bucket), store: memoryStore(), data: memoryData({}), files, now: () => new Date(t) });
  await dpdp.consent.grant(subjectId, ["photos"]);
  const summary = await dpdp.rights.summary(subjectId);
  await dpdp.consent.withdraw(subjectId, ["photos"]);
  expect((await dpdp.retention.run()).done).toEqual([]);
  t += 366 * DAY;
  const report = await dpdp.retention.run();
  expect(report.failed).toEqual([]);
  return { held: summary.files?.[0]?.files ?? [], deleted: report.done[0]?.affected };
}

describe.skipIf(!s3Url)("s3Files with the real AWS SDK on an S3 server", () => {
  const s3 = new S3({ endpoint: s3Url!, region: "ap-south-1", forcePathStyle: true, credentials: { accessKeyId: "test", secretAccessKey: "test-secret" } });
  const put = (Bucket: string, Key: string, Body = "x") => s3.putObject({ Bucket, Key, Body });

  it("deletes a folder of more than a thousand files, and nobody else's", async () => {
    const bucket = `plain-${run}`;
    await s3.createBucket({ Bucket: bucket });
    const mine = Array.from({ length: 1005 }, (_, i) => `users/1/${i % 5}/p${i}.jpg`);
    for (let i = 0; i < mine.length; i += 50) await Promise.all(mine.slice(i, i + 50).map((k) => put(bucket, k)));
    await put(bucket, "users/10/a.jpg");
    const { held, deleted } = await eraseThrough(s3Files(s3), bucket, "1");
    expect(held).toHaveLength(1005);
    expect(held[0]).toMatchObject({ size: 1 });
    expect(deleted).toBe(1005);
    expect((await s3.listObjectsV2({ Bucket: bucket })).Contents?.map((o) => o.Key)).toEqual(["users/10/a.jpg"]);
  }, 60_000);

  it("deletes old versions too, where the bucket keeps them", async () => {
    const bucket = `versioned-${run}`;
    await s3.createBucket({ Bucket: bucket });
    await s3.putBucketVersioning({ Bucket: bucket, VersioningConfiguration: { Status: "Enabled" } });
    for (const body of ["one", "two", "three"]) await put(bucket, "users/1/a.jpg", body);
    await put(bucket, "users/1/b.jpg");
    await s3.deleteObject({ Bucket: bucket, Key: "users/1/b.jpg" }); // hidden behind a delete marker
    await put(bucket, "users/2/a.jpg");
    const { deleted } = await eraseThrough(s3Files(s3), bucket, "1");
    expect(deleted).toBe(2);
    const left = await s3.listObjectVersions({ Bucket: bucket });
    expect(left.Versions?.map((v) => v.Key)).toEqual(["users/2/a.jpg"]);
    expect(left.DeleteMarkers ?? []).toEqual([]);
  }, 60_000);

  it("throws for a bucket that doesn't exist", async () => {
    for (const versions of [true, false]) await expect(s3Files(s3, { versions }).deleteFolder(`missing-${run}`, "users/1/")).rejects.toThrow();
  });
});

describe.skipIf(!storageUrl)("supabaseFiles with the real supabase-js on Supabase Storage", () => {
  // supabase-js finds Storage at <url>/storage/v1; a bare storage-api server has it at the root.
  const direct = (key: string) =>
    createClient("http://storage.test", key, {
      global: { fetch: (input, init) => fetch(String(input instanceof Request ? input.url : input).replace("http://storage.test/storage/v1", storageUrl!), init) },
    });
  const admin = direct(process.env.DPDP_STORAGE_SERVICE_KEY ?? "unset");
  const bucket = `photos-${run}`;
  beforeAll(async () => {
    const { error } = await admin.storage.createBucket(bucket);
    expect(error).toBeNull();
  });

  it("deletes nested folders across pages, and nobody else's", async () => {
    const mine = Array.from({ length: 130 }, (_, i) => (i % 3 === 0 ? `users/1/2026/${i % 2}/p${i}.txt` : `users/1/p${i}.txt`));
    for (let i = 0; i < mine.length; i += 10) {
      for (const { error } of await Promise.all(mine.slice(i, i + 10).map((p) => admin.storage.from(bucket).upload(p, "hello", { contentType: "text/plain" })))) expect(error).toBeNull();
    }
    await admin.storage.from(bucket).upload("users/10/a.txt", "hello", { contentType: "text/plain" });
    const { held, deleted } = await eraseThrough(supabaseFiles(admin), bucket, "1");
    expect(held.map((f) => f.path).sort()).toEqual([...mine].sort());
    expect(held[0]).toMatchObject({ size: 5 });
    expect(deleted).toBe(130);
    expect(await supabaseFiles(admin).list(bucket, "users/1/")).toEqual([]);
    expect(await supabaseFiles(admin).list(bucket, "users/10/")).toMatchObject([{ path: "users/10/a.txt" }]);
  }, 60_000);

  it("throws for a bucket that doesn't exist, or a key that can't see it, instead of finding it empty", async () => {
    await expect(supabaseFiles(admin).deleteFolder(`missing-${run}`, "users/1/")).rejects.toThrow("Check the bucket's name");
    const anon = direct(process.env.DPDP_STORAGE_ANON_KEY ?? "unset");
    await expect(supabaseFiles(anon).deleteFolder(bucket, "users/10/")).rejects.toThrow("service role key");
    await expect(supabaseFiles(anon).list(bucket, "users/10/")).rejects.toThrow("service role key");
  });
});
