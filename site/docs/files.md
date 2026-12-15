---
title: Files in storage
description: Erase people's uploads in Supabase Storage or S3 together with their data, and show them in notices and access requests.
---

> New in 0.9.

Deleting a person's rows doesn't delete their files. Profile pictures, uploads and scanned documents stay in the bucket until something removes them. List them in the config, next to `data`, and dpdp-kit deletes them when no purpose is left for them.

```ts
export default defineConfig({
  // fiduciary, purposes, data…
  files: {
    avatars: {
      bucket: "avatars",
      path: "{subjectId}/",
      category: "content",
      label: "Profile picture",
      purposes: ["account"],
    },
    invoices: {
      bucket: "documents",
      path: "invoices/{subjectId}/",
      category: "financial",
      label: "Invoices",
      purposes: ["orders"],
      legalHold: { reason: "GST records", keep: "8y" },
    },
  },
});
```

- **`bucket`** and **`path`**: where one person's files are. `path` is a folder with `{subjectId}` where the person's id goes, ending in `/`. Erasing deletes everything inside it.
- **`category`**, **`label`**, **`purposes`** and **`protect`** work as they do for [fields](../config/#data).
- **`legalHold`**: another law makes you keep them. They're deleted once `keep` has passed.

The audit refuses a path that can't tell people apart: one without `{subjectId}`, one that doesn't end in `/` (person `1` would match `10/photo.jpg`), or a folder inside another entry's. An id with a slash in it is refused when the task runs.

## Connect your storage

### Supabase Storage

```ts
import { createClient } from "@supabase/supabase-js";
import { supabaseFiles } from "dpdp-kit/supabase";

const admin = createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!);

export const dpdp = createDpdp({ config, store, data, files: supabaseFiles(admin) });
```

Use the service role key, on your server only. Before it lists or deletes anything, it checks that the bucket is there and that the key can see it: Supabase reports a misspelt bucket as an empty folder, which would otherwise count as erased.

### Amazon S3

```ts
import { S3 } from "@aws-sdk/client-s3";
import { s3Files } from "dpdp-kit/s3";

export const dpdp = createDpdp({ config, store, data, files: s3Files(new S3({ region: "ap-south-1" })) });
```

**It deletes every version of each file.** In a bucket with versioning, an ordinary delete only hides the file and keeps its old versions, so the data would still be there. The credentials need `s3:ListBucket`, `s3:ListBucketVersions`, `s3:DeleteObject` and `s3:DeleteObjectVersion`. This works on buckets without versioning too.

For S3-compatible storage that can't list versions, pass `s3Files(client, { versions: false })`, and make sure versioning is off there.

### Anything else

Pass your own `FileAccess`: `list(bucket, folder)` and `deleteFolder(bucket, folder)`. Both must include nested folders, and `deleteFolder` must throw if any file is left. `memoryFiles()` is included for tests.

## What happens to the files

- **Erasure.** A withdrawal, an objection, inactivity, an erasure request or an account deletion schedules a `delete-files` task when no purpose is left. It waits for `minimumRetention` and `afterWithdrawal`, like [any erasure](../erasure/), and `retention.run()` carries it out. `affected` is the number of files deleted.
- **Access requests.** `rights.summary()` lists the person's files (path and size) under `files`, and the privacy centre shows how many there are. To give people the files themselves, make signed links with your storage.
- **The notice** names them by their `label`. Translations use the key `files.avatars`.
- **The access log and breach records** take `"files.avatars"`, or `"files"` for all of them.
- **The evidence report** lists each entry with its bucket, purposes and hold.

## What it doesn't cover

- **Files that aren't in a folder per person**, such as random names kept in a column. dpdp-kit can't find them by id. Move them into a folder per person, or delete them in a processor's [`erase` hook](../erasure/#processor-hooks), before the rows that name them go.
- **Copies elsewhere**: a CDN's cache, backups, resized images in another bucket. List other buckets as entries of their own.
