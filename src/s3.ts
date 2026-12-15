import type { FileAccess, StoredFile } from "./files.js";

interface Version {
  Key?: string | undefined;
  VersionId?: string | undefined;
}

/** The part of the AWS SDK's `S3` client `s3Files()` uses. */
export interface S3Like {
  listObjectsV2(input: { Bucket: string; Prefix: string; ContinuationToken?: string }): Promise<{
    Contents?: Array<{ Key?: string | undefined; Size?: number | undefined }> | undefined;
    IsTruncated?: boolean | undefined;
    NextContinuationToken?: string | undefined;
  }>;
  listObjectVersions(input: { Bucket: string; Prefix: string; KeyMarker?: string; VersionIdMarker?: string }): Promise<{
    Versions?: Version[] | undefined;
    DeleteMarkers?: Version[] | undefined;
    IsTruncated?: boolean | undefined;
    NextKeyMarker?: string | undefined;
    NextVersionIdMarker?: string | undefined;
  }>;
  deleteObjects(input: { Bucket: string; Delete: { Objects: Array<{ Key: string; VersionId?: string }>; Quiet: boolean } }): Promise<{
    Errors?: Array<{ Key?: string | undefined; Code?: string | undefined; Message?: string | undefined }> | undefined;
  }>;
}

export interface S3FilesOptions {
  /**
   * Delete every version of each file. Default true: in a bucket with versioning, an ordinary delete
   * only hides the file and keeps its old versions. It works without versioning too, and needs the
   * `s3:ListBucketVersions` and `s3:DeleteObjectVersion` permissions. Set false only for storage
   * that can't list versions, and make sure versioning is off there.
   */
  versions?: boolean;
}

/** S3 deletes at most 1000 at once. */
const BATCH = 1000;

/**
 * File access for Amazon S3 and storage with the same API. Pass the SDK's `S3` client:
 *
 * ```ts
 * import { S3 } from "@aws-sdk/client-s3";
 * const dpdp = createDpdp({ config, store, data, files: s3Files(new S3({ region: "ap-south-1" })) });
 * ```
 */
export function s3Files(s3: S3Like, options: S3FilesOptions = {}): FileAccess {
  const versions = options.versions ?? true;

  async function list(bucket: string, folder: string): Promise<StoredFile[]> {
    const files: StoredFile[] = [];
    let token: string | undefined;
    do {
      const page = await s3.listObjectsV2({ Bucket: bucket, Prefix: folder, ...(token ? { ContinuationToken: token } : {}) });
      for (const o of page.Contents ?? []) if (o.Key !== undefined) files.push({ path: o.Key, ...(o.Size !== undefined ? { size: o.Size } : {}) });
      token = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (token);
    return files;
  }

  async function everyVersion(bucket: string, folder: string): Promise<Array<{ Key: string; VersionId?: string }>> {
    const found: Array<{ Key: string; VersionId?: string }> = [];
    let next: { KeyMarker?: string; VersionIdMarker?: string } | undefined = {};
    while (next) {
      const page: Awaited<ReturnType<S3Like["listObjectVersions"]>> = await s3.listObjectVersions({ Bucket: bucket, Prefix: folder, ...next });
      for (const v of [...(page.Versions ?? []), ...(page.DeleteMarkers ?? [])]) {
        if (v.Key !== undefined) found.push({ Key: v.Key, ...(v.VersionId !== undefined ? { VersionId: v.VersionId } : {}) });
      }
      next =
        page.IsTruncated && page.NextKeyMarker !== undefined
          ? { KeyMarker: page.NextKeyMarker, ...(page.NextVersionIdMarker !== undefined ? { VersionIdMarker: page.NextVersionIdMarker } : {}) }
          : undefined;
    }
    return found;
  }

  return {
    list,
    async deleteFolder(bucket, folder) {
      const objects = versions ? await everyVersion(bucket, folder) : (await list(bucket, folder)).map((f) => ({ Key: f.path }));
      for (let i = 0; i < objects.length; i += BATCH) {
        const { Errors: errors = [] } = await s3.deleteObjects({ Bucket: bucket, Delete: { Objects: objects.slice(i, i + BATCH), Quiet: true } });
        // S3 answers 200 even when it refused some: an object lock, or a missing permission.
        if (errors.length > 0) throw new Error(`S3 didn't delete ${errors.length} object(s) in ${bucket}: ${errors[0]!.Code ?? ""} ${errors[0]!.Message ?? ""}`.trim());
      }
      return new Set(objects.map((o) => o.Key)).size;
    },
  };
}
