import type { FileAccess, StoredFile } from "./files.js";

interface ListedObject {
  name: string;
  /** null for a nested folder. */
  id: string | null;
  metadata?: Record<string, unknown> | null;
}
type Result<T> = PromiseLike<{ data: T | null; error: unknown }>;

/** The part of a supabase-js client `supabaseFiles()` uses. */
export interface SupabaseLike {
  storage: {
    getBucket(id: string): Result<unknown>;
    from(bucket: string): {
      list(path: string, options: { limit: number; offset: number; sortBy: { column: string; order: string } }): Result<ListedObject[]>;
      remove(paths: string[]): Result<unknown[]>;
    };
  };
}

const PAGE = 100;

/**
 * File access for Supabase Storage. Pass a client made with the service role (secret) key, on your
 * server only: the anon key can't see other people's files.
 *
 * ```ts
 * const admin = createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!);
 * const dpdp = createDpdp({ config, store, data, files: supabaseFiles(admin) });
 * ```
 */
export function supabaseFiles(client: SupabaseLike): FileAccess {
  const failed = (what: string, bucket: string, error: unknown) =>
    new Error(`Supabase Storage couldn't ${what} bucket ${JSON.stringify(bucket)}: ${error && typeof error === "object" && "message" in error ? String(error.message) : String(error)}`);

  async function list(bucket: string, folder: string): Promise<StoredFile[]> {
    // Listing a bucket that doesn't exist, or that this key can't see, gives no files and no error,
    // which would count as erased.
    const { error: hidden } = await client.storage.getBucket(bucket);
    if (hidden) throw new Error(`${failed("open", bucket, hidden).message}. Check the bucket's name, and that the client uses the service role key`);
    const files: StoredFile[] = [];
    const folders = [folder];
    for (let at = folders.pop(); at !== undefined; at = folders.pop()) {
      for (let offset = 0; ; ) {
        const { data, error } = await client.storage.from(bucket).list(at.slice(0, -1), { limit: PAGE, offset, sortBy: { column: "name", order: "asc" } });
        if (error || !data) throw failed("list files in", bucket, error ?? "no answer");
        for (const entry of data) {
          if (entry.id === null) folders.push(`${at}${entry.name}/`);
          else files.push({ path: `${at}${entry.name}`, ...(typeof entry.metadata?.size === "number" ? { size: entry.metadata.size } : {}) });
        }
        // A server can cap pages below PAGE, so only an empty page is the end.
        if (data.length === 0) break;
        offset += data.length;
      }
    }
    return files;
  }

  return {
    list,
    async deleteFolder(bucket, folder) {
      const files = await list(bucket, folder);
      for (let i = 0; i < files.length; i += PAGE) {
        const { error } = await client.storage.from(bucket).remove(files.slice(i, i + PAGE).map((f) => f.path));
        if (error) throw failed("delete files from", bucket, error);
      }
      // Without permission, remove() deletes nothing and reports no error.
      const left = files.length > 0 ? (await list(bucket, folder)).length : 0;
      if (left > 0) throw new Error(`Supabase Storage left ${left} file(s) in bucket ${JSON.stringify(bucket)}: use the service role key`);
      return files.length;
    },
  };
}
