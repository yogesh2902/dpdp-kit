import type { DpdpConfig, FilesDef } from "./config.js";
import { DpdpError } from "./errors.js";

/** One stored file. */
export interface StoredFile {
  /** Its full path (or key) in the bucket. */
  path: string;
  /** Size in bytes, when the storage says. */
  size?: number;
}

/**
 * How dpdp-kit reaches people's files in storage: to show a person what you hold (Section 11) and to
 * erase it (Section 8(7)). Use `supabaseFiles()` from `dpdp-kit/supabase`, `s3Files()` from
 * `dpdp-kit/s3`, or your own. `folder` always ends in `/`: match it as it is, never without the
 * slash, or `1/` would also take `10/photo.jpg`.
 */
export interface FileAccess {
  /** Every file in the folder, in nested folders too. An empty or missing folder is an empty list. */
  list(bucket: string, folder: string): Promise<StoredFile[]>;
  /** Delete every file in the folder, in nested folders too. Returns how many. Throws if any is left. */
  deleteFolder(bucket: string, folder: string): Promise<number>;
}

const PLACE = "{subjectId}";

/**
 * Why `path` can't say where one person's files are, or undefined if it can. It must be a folder
 * with the person's id in it: erasing deletes everything inside.
 */
export function filesPathProblem(path: unknown): string | undefined {
  if (typeof path !== "string" || !path.includes(PLACE)) return `must contain ${PLACE}, so each person's files can be told apart`;
  if (!path.endsWith("/")) return 'must be a folder, ending in "/": without it, the files of person 1 would also match person 10';
  const parts = path.slice(0, -1).split("/");
  if (parts.some((p) => p === "" || p === "." || p === "..")) return 'can\'t start with "/" or have empty, "." or ".." parts';
  return undefined;
}

/** The person's folder for a `config.files` entry. Throws rather than point outside it. */
export function personFolder(def: FilesDef, key: string, subjectId: string): string {
  const problem = filesPathProblem(def.path);
  if (problem) throw new DpdpError("invalid-config", `files.${key}.path ${problem}`);
  // "a/b" would be inside a's folder, and ".." outside every folder.
  if (subjectId.trim() === "" || /[/\\]/.test(subjectId) || subjectId === "." || subjectId === "..") {
    throw new DpdpError("invalid-subject", `${JSON.stringify(subjectId)} can't be used as a folder name in files.${key}.path`);
  }
  return def.path.split(PLACE).join(subjectId);
}

/**
 * Every item of personal data in the config, fields and files alike, as `"users.phone"` and
 * `"files.avatars"`.
 */
export function personalItems(config: DpdpConfig<string>) {
  return [
    ...Object.entries(config.data ?? {}).flatMap(([key, table]) =>
      Object.entries(table.fields ?? {}).map(([name, def]) => ({ key: `${key}.${name}`, name, def, path: `data.${key}.fields.${name}` })),
    ),
    ...Object.entries(config.files ?? {}).map(([name, def]) => ({ key: `files.${name}`, name, def, path: `files.${name}` })),
  ];
}

/** File access over plain lists of paths, for tests and examples. */
export function memoryFiles(buckets: Record<string, string[]>): FileAccess & { readonly buckets: Record<string, string[]> } {
  return {
    buckets,
    async list(bucket, folder) {
      return (buckets[bucket] ?? []).filter((p) => p.startsWith(folder)).map((path) => ({ path }));
    },
    async deleteFolder(bucket, folder) {
      const before = buckets[bucket] ?? [];
      buckets[bucket] = before.filter((p) => !p.startsWith(folder));
      return before.length - buckets[bucket].length;
    },
  };
}
