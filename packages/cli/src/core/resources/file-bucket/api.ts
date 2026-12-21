import { join } from "node:path";
import type { KyResponse, RetryOptions } from "ky";
import { getAppClient } from "@/core/clients/index.js";
import { CONFIG_FILE_EXTENSION } from "@/core/consts.js";
import {
  ApiError,
  ConfigInvalidError,
  FileBucketsNotEnabledError,
  SchemaValidationError,
} from "@/core/errors.js";
import { sameBucketDefinition } from "./config.js";
import type {
  FileBucket,
  RemoteFileBucket,
  SyncFileBucketsResult,
} from "./schema.js";
import {
  FileBucketErrorBodySchema,
  ListFileBucketsResponseSchema,
} from "./schema.js";

/** The page size asked for when listing; the platform's maximum. */
const LIST_PAGE_SIZE = 100;

/**
 * `PUT` and `DELETE` can answer 503 `file_bucket_not_saved` (the file was
 * committed but the bucket was not saved) and any request can answer 429 with
 * `Retry-After`. Both mean "send the same request again", which ky already does
 * for these methods and codes, honouring `Retry-After`. This only bounds it: a
 * few attempts, and no single wait longer than a minute.
 */
const RETRY: RetryOptions = { limit: 3, maxRetryAfter: 60_000 };

/**
 * The CLI's error for a failed file bucket request. The endpoints answer
 * `{"error": {"code", "message", "details"}}`, which the shared formatter does
 * not read, so the platform's own message is put back in front here:
 *
 * - `file_buckets_not_enabled` → {@link FileBucketsNotEnabledError}, a user error.
 * - `invalid_bucket_file` → {@link ConfigInvalidError} naming the file, with the
 *   platform's message verbatim.
 * - anything else → an {@link ApiError} carrying the platform's message and code.
 */
async function toFileBucketError(
  error: unknown,
  context: string,
  filePath?: string,
): Promise<Error> {
  const apiError = await ApiError.fromHttpError(error, context);
  const parsed = FileBucketErrorBodySchema.safeParse(apiError.responseBody);
  if (!parsed.success) {
    return apiError;
  }
  const { code, message } = parsed.data.error;
  if (code === "file_buckets_not_enabled") {
    return new FileBucketsNotEnabledError(message, { cause: apiError });
  }
  if (code === "invalid_bucket_file" && filePath) {
    return new ConfigInvalidError(
      `Invalid file bucket ${filePath}: ${message}`,
      filePath,
      {
        hints: [{ message: `Fix ${filePath} and run the command again` }],
        cause: apiError,
      },
    );
  }
  return new ApiError(`Error ${context}: ${message} (${code})`, {
    statusCode: apiError.statusCode,
    requestUrl: apiError.requestUrl,
    requestMethod: apiError.requestMethod,
    requestBody: apiError.requestBody,
    responseBody: apiError.responseBody,
    requestId: apiError.requestId,
    cause: apiError,
  });
}

function bucketPath(name: string): string {
  return `storage/buckets/${encodeURIComponent(name)}`;
}

/**
 * Every bucket the app has, as stored: each one's file text, unparsed and
 * unvalidated (a file that fails validation is still listed). Pages until the
 * server says there are no more.
 */
export async function listFileBuckets(): Promise<RemoteFileBucket[]> {
  const appClient = getAppClient();
  const items: RemoteFileBucket[] = [];
  const seenCursors = new Set<string>();
  let cursor: string | null = null;

  do {
    const searchParams: Record<string, string | number> = {
      limit: LIST_PAGE_SIZE,
    };
    if (cursor) {
      searchParams.cursor = cursor;
    }

    let response: KyResponse;
    try {
      response = await appClient.get("storage/buckets", {
        searchParams,
        retry: RETRY,
      });
    } catch (error) {
      throw await toFileBucketError(error, "fetching file buckets");
    }

    const result = ListFileBucketsResponseSchema.safeParse(
      await response.json(),
    );
    if (!result.success) {
      throw new SchemaValidationError(
        "Invalid response from server",
        result.error,
      );
    }
    items.push(...result.data.items);

    cursor = result.data.nextCursor;
    if (cursor !== null) {
      if (seenCursors.has(cursor)) {
        throw new ApiError(
          "Error fetching file buckets: the server returned the same page cursor twice",
        );
      }
      seenCursors.add(cursor);
    }
  } while (cursor !== null);

  return items;
}

/**
 * Create or replace one bucket with the file's text, exactly as written.
 * Repeating it is safe, so it is retried on 503 `file_bucket_not_saved`.
 */
async function putFileBucket(
  name: string,
  content: string,
  filePath?: string,
): Promise<void> {
  try {
    await getAppClient().put(bucketPath(name), {
      json: { content },
      retry: RETRY,
    });
  } catch (error) {
    throw await toFileBucketError(
      error,
      `saving file bucket "${name}"`,
      filePath,
    );
  }
}

/**
 * Delete one bucket's file. The bucket's stored files stay; they fall back to
 * the closed default. A bucket already gone counts as deleted.
 */
async function deleteFileBucket(name: string): Promise<void> {
  try {
    await getAppClient().delete(bucketPath(name), { retry: RETRY });
  } catch (error) {
    const mapped = await toFileBucketError(
      error,
      `deleting file bucket "${name}"`,
    );
    if (isFileBucketNotFound(mapped)) {
      return;
    }
    throw mapped;
  }
}

function isFileBucketNotFound(error: Error): boolean {
  if (!(error instanceof ApiError) || error.statusCode !== 404) {
    return false;
  }
  const parsed = FileBucketErrorBodySchema.safeParse(error.responseBody);
  return parsed.success && parsed.data.error.code === "file_bucket_not_found";
}

/**
 * Make the app's buckets match the project's, like agent skills: send each
 * bucket whose definition differs from the stored one, then delete stored buckets the
 * project no longer has.
 *
 * An empty list sends nothing and deletes nothing, so a project with no
 * `file-buckets/` folder (or only blank files in it) never removes remote
 * buckets.
 *
 * @param buckets - The project's buckets, from `readAllFileBuckets(dir)`.
 * @param dir - The folder they were read from, to name a refused file.
 */
export async function pushFileBuckets(
  buckets: FileBucket[],
  dir: string,
): Promise<SyncFileBucketsResult> {
  const result: SyncFileBucketsResult = {
    created: [],
    updated: [],
    deleted: [],
  };
  if (buckets.length === 0) {
    return result;
  }

  const remote = await listFileBuckets();
  const remoteByName = new Map(remote.map((b) => [b.name, b]));
  const localNames = new Set(buckets.map((b) => b.name));

  for (const bucket of buckets) {
    const prev = remoteByName.get(bucket.name);
    if (prev && sameBucketDefinition(prev.content, bucket.raw)) {
      continue;
    }
    await putFileBucket(
      bucket.name,
      bucket.raw,
      join(dir, `${bucket.name}.${CONFIG_FILE_EXTENSION}`),
    );
    (prev ? result.updated : result.created).push(bucket.name);
  }

  for (const stored of remote) {
    if (!localNames.has(stored.name)) {
      await deleteFileBucket(stored.name);
      result.deleted.push(stored.name);
    }
  }

  return result;
}
