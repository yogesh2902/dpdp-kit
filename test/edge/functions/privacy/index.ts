// The built package as a Supabase Edge Function, with Postgres: scripts/test-servers.sh edge.
import pg from "npm:pg@8.16.3";
import { createDpdp, defineConfig, memoryFiles } from "../../dist/index.js";
import { createHandlers } from "../../dist/next.js";
import { DPDP_DDL, postgresData, postgresStore } from "../../dist/postgres.js";
import { createEncryptor } from "../../dist/protect.js";

declare const Deno: { env: { get(name: string): string | undefined }; serve(handler: (req: Request) => Promise<Response>): void; version: { deno: string } };

const DAY = 24 * 60 * 60 * 1000;
const config = defineConfig({
  fiduciary: { name: "Spots", grievanceUrl: "https://spots.example/grievance" },
  purposes: {
    account: { basis: "legitimate-use", legitimateUse: "7(a)", retain: "while-active" },
    gallery: { basis: "consent", retain: { afterWithdrawal: "0d" }, description: "Show your photos" },
  },
  data: {
    people: { table: "people", subject: "id", fields: { name: { category: "identity", purposes: ["account"] }, bio: { category: "content", purposes: ["gallery"] } } },
    likes: { table: "likes", subject: "person", erase: "rows", fields: { photo: { category: "behavioural", purposes: ["gallery"] } } },
  },
  files: { photos: { bucket: "photos", path: "{subjectId}/", category: "content", purposes: ["gallery"] } },
  minimumRetention: "1y",
});

const same = (what: string, got: unknown, want: unknown) => {
  if (JSON.stringify(got) !== JSON.stringify(want)) throw new Error(`${what}: got ${JSON.stringify(got)}, wanted ${JSON.stringify(want)}`);
};

async function check() {
  const pool = new pg.Pool({ connectionString: Deno.env.get("DATABASE_URL"), max: 2 });
  const query = async (text: string, params: readonly unknown[] = []) => (await pool.query(text, [...params])).rows;
  try {
    await query(`DROP SCHEMA public CASCADE; CREATE SCHEMA public; ${DPDP_DDL}`);
    await query(`CREATE TABLE people (id text PRIMARY KEY, name text NOT NULL, bio text); CREATE TABLE likes (person text NOT NULL, photo text NOT NULL);
      INSERT INTO people VALUES ('1', 'Asha', 'Hello'); INSERT INTO likes VALUES ('1', 'p1'), ('2', 'p1')`);

    let now = Date.now();
    const files = memoryFiles({ photos: ["1/a.jpg", "10/a.jpg"] });
    const dpdp = createDpdp({ config, store: postgresStore(query), data: postgresData(query), files, now: () => new Date(now) });
    const heard: string[] = [];
    dpdp.on("consent.granted", () => void heard.push("granted"));

    // Consent over the HTTP handlers, as a client would give it.
    const handlers = createHandlers(dpdp, { base: "/privacy", subject: () => "1" });
    const res = await handlers.POST(new Request("http://edge/privacy/consents", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ purposes: ["gallery"] }) }));
    if (res.status >= 400) throw new Error(`POST consents: ${res.status} ${await res.text()}`);
    same("consent", await dpdp.consent.has("1", "gallery"), true);
    same("chain", (await dpdp.consent.verify("1")).ok, true);
    same("files held", (await dpdp.rights.summary("1")).files?.[0]?.files, [{ path: "1/a.jpg" }]);

    await dpdp.consent.withdraw("1", ["gallery"]);
    now += 366 * DAY;
    const report = await dpdp.daily();
    same("daily errors", report.errors, []);
    same("failed", report.retention?.failed, []);
    same("people", await query("SELECT * FROM people"), [{ id: "1", name: "Asha", bio: null }]);
    same("likes", await query("SELECT * FROM likes"), [{ person: "2", photo: "p1" }]);
    same("files", files.buckets.photos, ["10/a.jpg"]);
    same("events", heard, ["granted"]);

    const enc = createEncryptor({ current: "k1", keys: { k1: "MDEyMzQ1Njc4OTAxMjM0NTY3ODkwMTIzNDU2Nzg5MDE=" } } as never) as { encrypt(v: string): string; decrypt(v: string): string };
    same("encryption", enc.decrypt(enc.encrypt("98xxxxxx01")), "98xxxxxx01");
    return { ok: true, deno: Deno.version.deno };
  } finally {
    await pool.end();
  }
}

Deno.serve(async () => {
  try {
    return Response.json(await check());
  } catch (error) {
    return Response.json({ ok: false, error: String((error as Error).stack ?? error) }, { status: 500 });
  }
});
