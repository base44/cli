import { z } from "zod";

/**
 * A rule is the platform's to judge (it runs the entity rule validator on each
 * one), so it is carried here as written. Only which rules a bucket may hold is
 * checked: the platform refuses any other key, and a left-out rule is closed.
 */
const FileBucketRuleSchema = z.unknown();

const FileBucketRlsSchema = z.strictObject({
  create: FileBucketRuleSchema.optional(),
  read: FileBucketRuleSchema.optional(),
  update: FileBucketRuleSchema.optional(),
  delete: FileBucketRuleSchema.optional(),
});

/**
 * The shape of `base44/file-buckets/<Name>.jsonc`. Strict at the top level
 * because the platform is: `name` and `rls` are the only keys it accepts.
 * That `name` equals the file name is checked by the reader, which knows the file.
 */
export const FileBucketDefinitionSchema = z.strictObject({
  name: z.string(),
  rls: FileBucketRlsSchema.optional(),
});

export type FileBucketDefinition = z.infer<typeof FileBucketDefinitionSchema>;

export interface FileBucket {
  /** The file name without `.jsonc`, which the definition's `name` equals. */
  name: string;
  /** The file, parsed and checked for shape. */
  definition: FileBucketDefinition;
  /** The file exactly as written. The version lane sends this, not `definition`. */
  raw: string;
}

// ─── Platform API (`/api/apps/{app_id}/storage/buckets`) ──────────────────

/**
 * The platform's rule for a bucket name, and the path segment it is sent as.
 * Checked on what the server returns too: a pulled name becomes a file name.
 */
const FILE_BUCKET_NAME_REGEX = /^[A-Za-z0-9_]{1,100}$/;

/** One bucket as the platform stores it: its file's text, unparsed. */
export const RemoteFileBucketSchema = z.object({
  name: z.string().regex(FILE_BUCKET_NAME_REGEX),
  content: z.string(),
});

export type RemoteFileBucket = z.infer<typeof RemoteFileBucketSchema>;

export const ListFileBucketsResponseSchema = z
  .object({
    items: z.array(RemoteFileBucketSchema),
    next_cursor: z.string().nullable(),
  })
  .transform((data) => ({
    items: data.items,
    nextCursor: data.next_cursor,
  }));

/** The error envelope on every non-2xx from the storage/buckets endpoints. */
export const FileBucketErrorBodySchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    details: z.record(z.string(), z.unknown()).optional().nullable(),
  }),
});

export interface SyncFileBucketsResult {
  created: string[];
  updated: string[];
  deleted: string[];
}
