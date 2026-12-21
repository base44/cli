import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { globby } from "globby";
import JSON5 from "json5";
import { CONFIG_FILE_EXTENSION } from "@/core/consts.js";
import { ConfigInvalidError, SchemaValidationError } from "@/core/errors.js";
import {
  deleteFile,
  pathExists,
  readTextFile,
  writeFile,
} from "@/core/utils/fs.js";
import type { FileBucket, RemoteFileBucket } from "./schema.js";
import { FileBucketDefinitionSchema } from "./schema.js";

/**
 * The folder under `base44/` the platform reads buckets from. Fixed, not a
 * `*Dir` setting, because the platform's path is fixed: a bucket file anywhere
 * else is an ordinary file there.
 */
export const FILE_BUCKETS_DIR = "file-buckets";

const SUFFIX = `.${CONFIG_FILE_EXTENSION}`;

/**
 * Each bucket file as written, keyed by bucket name: `file-buckets/Contracts.jsonc`
 * is `Contracts`. Only `.jsonc` files directly in the folder are buckets. A blank
 * file is included: to the platform it says "no bucket by this name".
 *
 * Unvalidated on purpose. This is what the version lane declares, and the
 * platform validates it there, before signing anything.
 */
export async function readFileBucketSources(
  dir: string,
): Promise<Record<string, string>> {
  if (!(await pathExists(dir))) {
    return {};
  }
  const files = await globby(`*${SUFFIX}`, {
    cwd: dir,
    onlyFiles: true,
    followSymbolicLinks: false,
  });
  const sources: Record<string, string> = {};
  for (const file of files.sort()) {
    sources[file.slice(0, -SUFFIX.length)] = await readTextFile(
      join(dir, file),
    );
  }
  return sources;
}

function parseBucketFile(name: string, raw: string, filePath: string) {
  let parsed: unknown;
  try {
    parsed = JSON5.parse(raw);
  } catch (error) {
    throw new ConfigInvalidError(
      `File contains invalid JSON: ${filePath} (${error instanceof Error ? error.message : String(error)})`,
      filePath,
      { cause: error instanceof Error ? error : undefined },
    );
  }
  const result = FileBucketDefinitionSchema.safeParse(parsed);
  if (!result.success) {
    throw new SchemaValidationError(
      "Invalid file bucket",
      result.error,
      filePath,
    );
  }
  if (result.data.name !== name) {
    throw new ConfigInvalidError(
      `File bucket "name" must equal its file name, "${name}" (got ${JSON.stringify(result.data.name)}): ${filePath}`,
      filePath,
    );
  }
  return result.data;
}

/**
 * The project's file buckets, read from the same files {@link readFileBucketSources}
 * reads and checked for shape: valid JSONC, only `name` and `rls`, `rls` holding
 * only `create`, `read`, `update` and `delete`, and `name` equal to the file name.
 * The rules themselves are the platform's to validate. A blank file defines no
 * bucket, as on the platform, so it is skipped rather than refused.
 */
export async function readAllFileBuckets(dir: string): Promise<FileBucket[]> {
  const sources = await readFileBucketSources(dir);
  return Object.entries(sources)
    .filter(([, raw]) => raw.trim() !== "")
    .map(([name, raw]) => ({
      name,
      definition: parseBucketFile(name, raw, join(dir, `${name}${SUFFIX}`)),
      raw,
    }));
}

/** Like agent schemas, compare the parsed definitions. Stored rules can lose source comments. */
export function sameBucketDefinition(left: string, right: string): boolean {
  if (left === right) return true;
  try {
    return isDeepStrictEqual(JSON5.parse(left), JSON5.parse(right));
  } catch {
    // A valid copy can still replace malformed source on the other side.
    return false;
  }
}

/** Keep local formatting for identical rules. Write changed files as received. */
export async function writeFileBuckets(
  dir: string,
  remote: RemoteFileBucket[],
): Promise<{ written: string[]; deleted: string[] }> {
  const existing = new Map(Object.entries(await readFileBucketSources(dir)));
  const remoteNames = new Set(remote.map((b) => b.name));

  const deleted: string[] = [];
  for (const name of existing.keys()) {
    if (!remoteNames.has(name)) {
      await deleteFile(join(dir, `${name}${SUFFIX}`));
      deleted.push(name);
    }
  }

  const written: string[] = [];
  for (const bucket of remote) {
    const local = existing.get(bucket.name);
    if (local !== undefined && sameBucketDefinition(local, bucket.content)) {
      continue;
    }
    await writeFile(join(dir, `${bucket.name}${SUFFIX}`), bucket.content);
    written.push(bucket.name);
  }

  return { written, deleted };
}
