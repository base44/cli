import { readFile } from "node:fs/promises";
import type { KyResponse } from "ky";
import ky, { HTTPError } from "ky";
import pMap from "p-map";
import { ApiError, InternalError } from "@/core/errors.js";
import type {
  AssetFile,
  AssetManifestResult,
  AssetUploadProgress,
  CfAssetUploads,
  DeploymentProgress,
  PresignedAssetUpload,
  S3AssetUploads,
} from "./schema.js";
import { AssetUploadResponseSchema } from "./schema.js";

export const DEFAULT_UPLOAD_CONCURRENCY = 3;

/** Each worker holds a whole file in memory, so the ceiling is a memory bound. */
export const MAX_UPLOAD_CONCURRENCY = 50;

const MAX_UPLOAD_ATTEMPTS = 3;
const RETRY_BASE_DELAY_MS = 500;

/**
 * Shared by both upload arms. ky's default status codes are exactly what these
 * uploads want: an expired credential (401/403) fails fast instead of burning
 * every attempt, and a 429 waits out the server's `Retry-After`.
 *
 * A timed-out attempt is retried too, which ky does not do unless told: a
 * stalled connection is how an upload typically hangs, and the abort that ends
 * the attempt takes that connection down with it. Repeating either arm is safe.
 * A presigned PUT resends the same bytes to the same key, so a repeat can only
 * write what the first attempt would have; where a checksum is signed in, S3
 * refuses any other body. A bucket POST stores each file under its own content
 * hash, so a repeat can only store what is already there; ky already repeats it
 * after a dropped connection, which leaves the server in the same doubt a
 * timeout does.
 */
const UPLOAD_RETRY = {
  limit: MAX_UPLOAD_ATTEMPTS - 1,
  delay: (attempt: number) => RETRY_BASE_DELAY_MS * 2 ** (attempt - 1),
  retryOnTimeout: true,
} as const;

/** The part of an attempt's timeout that is not the body's: connecting, and the answer. */
const MIN_ATTEMPT_TIMEOUT_MS = 30_000;
/** What one attempt was always allowed; none gets more. */
const MAX_ATTEMPT_TIMEOUT_MS = 120_000;
/** The slowest pace an upload is waited out at: about 0.5 Mbit/s each. */
const SLOWEST_UPLOAD_BYTES_PER_SECOND = 64 * 1024;

/**
 * How long one attempt to upload `bytes` may take before it is retried: the
 * floor, plus the body at the slowest pace, up to the cap. A stalled small file
 * is retried after about 30s rather than 120s, so even three stalls in a row
 * end sooner than one used to. A large file on a slow link keeps the time its
 * size needs: three attempts of 120s, about 6 minutes at worst.
 */
function uploadAttemptTimeout(bytes: number): number {
  return Math.min(
    MAX_ATTEMPT_TIMEOUT_MS,
    MIN_ATTEMPT_TIMEOUT_MS +
      Math.ceil((bytes * 1000) / SLOWEST_UPLOAD_BYTES_PER_SECOND),
  );
}

/**
 * A URL's query string and fragment, wherever a URL appears in the text: up to
 * whitespace, or the quote or bracket a URL quoted in JSON or XML ends at,
 * none of which a presigned query contains unencoded.
 */
const URL_QUERY_OR_FRAGMENT = /(\bhttps?:\/\/[^\s?#"'<>]*)[?#][^\s"'<>]*/g;

function withoutUrlQueries(text: string): string {
  return text.replace(URL_QUERY_OR_FRAGMENT, (_, url: string) => url);
}

/**
 * An S3 error body, cut to its code and message. The rest is not safe to
 * repeat: a SignatureDoesNotMatch body quotes back the access key id, the
 * signature it was given and the string that was signed.
 */
function s3ErrorText(body: string): string {
  if (!body.includes("<Error>")) return body;
  const code = /<Code>([^<]*)<\/Code>/.exec(body)?.[1];
  const message = /<Message>([^<]*)<\/Message>/.exec(body)?.[1];
  return [code, message].filter(Boolean).join(": ") || "an XML error body";
}

/**
 * An upload's failure, in words that are safe to print, to emit under `--json`
 * and to report. A presigned URL is its own credential: the signature, the
 * access key id and the session token ride in its query string, and ky names
 * the full URL in every error it raises. So the URL is named without its query,
 * an S3 error body says only its code and message, and ky's error is not kept
 * as the cause, because error reporting sends a cause's message too.
 */
async function uploadError(error: unknown, what: string): Promise<ApiError> {
  const apiError = await ApiError.fromHttpError(error, what);
  let { message, responseBody } = apiError;
  if (typeof responseBody === "string") {
    const raw = responseBody;
    const safe = withoutUrlQueries(s3ErrorText(raw));
    // A body that is not JSON is quoted whole in the message.
    message = message.replace(raw, () => safe);
    responseBody = safe;
  }
  return new ApiError(withoutUrlQueries(message), {
    statusCode: apiError.statusCode,
    requestUrl: apiError.requestUrl && withoutUrlQueries(apiError.requestUrl),
    requestMethod: apiError.requestMethod,
    requestId: apiError.requestId,
    responseBody,
    hints: apiError.hints,
    details: apiError.details.map(withoutUrlQueries),
  });
}

/**
 * Upload the assets the create call said are still owed, to wherever it said
 * they go, and return the completion token when that target issues one.
 *
 * The target is the server's answer, not our choice: it groups hashes into
 * Cloudflare buckets for a worker deployment and presigns per-file S3 URLs for a
 * static one. Nothing owed means the server already holds every asset in the
 * manifest, so there is nothing to upload and no token to carry.
 */
export async function uploadDeploymentAssets(
  assetUploads: CfAssetUploads | S3AssetUploads | null,
  assets: AssetManifestResult,
  options: {
    concurrency?: number;
    progress?: DeploymentProgress;
  } = {},
): Promise<string | null> {
  const { concurrency, progress } = options;

  progress?.onAssets?.({
    totalAssets: Object.keys(assets.manifest).length,
    newAssets: countOwedAssets(assetUploads),
  });

  if (!assetUploads) {
    return null;
  }

  const uploadOptions = { concurrency, onProgress: progress?.onAssetUpload };
  switch (assetUploads.type) {
    case "cf":
      return await uploadAssetBuckets(
        assetUploads,
        assets.filesByHash,
        uploadOptions,
      );
    case "s3":
      await uploadPresignedAssets(assetUploads.uploads, assets, uploadOptions);
      return null;
  }
}

function countOwedAssets(
  assetUploads: CfAssetUploads | S3AssetUploads | null,
): number {
  if (!assetUploads) return 0;
  return assetUploads.type === "cf"
    ? new Set(assetUploads.buckets.flat()).size
    : assetUploads.uploads.length;
}

/**
 * POST the requested asset buckets directly to Cloudflare, authorized by the
 * upload-session jwt from create, and return the completion JWT finalize needs.
 */
async function uploadAssetBuckets(
  target: CfAssetUploads,
  filesByHash: Map<string, AssetFile>,
  options: {
    concurrency?: number;
    onProgress?: (progress: AssetUploadProgress) => void;
  } = {},
): Promise<string | null> {
  const { concurrency = DEFAULT_UPLOAD_CONCURRENCY, onProgress } = options;
  const { buckets } = target;
  const totalFiles = buckets.reduce((sum, bucket) => sum + bucket.length, 0);
  let uploadedFiles = 0;
  let completionJwt: string | null = null;

  await pMap(
    buckets,
    async (bucket) => {
      const jwt = await uploadAssetBucket(target, bucket, filesByHash);
      if (jwt) {
        completionJwt = jwt;
      }
      uploadedFiles += bucket.length;
      onProgress?.({ uploadedFiles, totalFiles });
    },
    { concurrency },
  );

  if (!completionJwt) {
    throw new ApiError(
      "Asset upload finished but the server did not return a completion token.",
    );
  }

  return completionJwt;
}

async function uploadAssetBucket(
  target: CfAssetUploads,
  bucket: string[],
  filesByHash: Map<string, AssetFile>,
): Promise<string | null> {
  const { formData, bytes } = await buildBucketForm(bucket, filesByHash);

  let response: KyResponse;
  try {
    response = await ky.post(target.url, {
      searchParams: { base64: "true" },
      headers: { Authorization: `Bearer ${target.jwt}` },
      body: formData,
      timeout: uploadAttemptTimeout(bytes),
      retry: { ...UPLOAD_RETRY, methods: ["post"] },
    });
  } catch (error) {
    if (
      error instanceof HTTPError &&
      (error.response.status === 401 || error.response.status === 403)
    ) {
      throw new ApiError(
        "This deploy's upload session has expired — rerun deploy. Already-uploaded assets are skipped on the next attempt.",
        { statusCode: error.response.status, cause: error },
      );
    }
    throw await uploadError(error, "uploading assets to Cloudflare");
  }

  const parsed = AssetUploadResponseSchema.safeParse(await response.json());
  const jwt = parsed.success ? parsed.data.result?.jwt : null;
  return jwt || null;
}

/** The bucket's form, and how many bytes of files it carries, as sent. */
async function buildBucketForm(
  bucket: string[],
  filesByHash: Map<string, AssetFile>,
): Promise<{ formData: FormData; bytes: number }> {
  const formData = new FormData();
  let bytes = 0;

  for (const hash of bucket) {
    const file = filesByHash.get(hash);
    if (!file) {
      throw new InternalError(
        `Server requested upload of unknown asset hash: ${hash}`,
      );
    }
    const content = await readFile(file.absolutePath);
    const part = new File([content.toString("base64")], hash, {
      type: file.contentType,
    });
    bytes += part.size;
    formData.append(hash, part);
  }

  return { formData, bytes };
}

/**
 * PUT static assets directly to their presigned S3 URLs. A presigned URL
 * carries its own authorization in the query string, so each request is a plain
 * fetch — never the app client, never an Authorization header.
 */
async function uploadPresignedAssets(
  uploads: PresignedAssetUpload[],
  assets: AssetManifestResult,
  options: {
    concurrency?: number;
    onProgress?: (progress: AssetUploadProgress) => void;
  } = {},
): Promise<void> {
  const { concurrency = DEFAULT_UPLOAD_CONCURRENCY, onProgress } = options;
  let uploadedFiles = 0;

  await pMap(
    uploads,
    async (upload) => {
      await uploadPresignedAsset(upload, assets);
      uploadedFiles++;
      onProgress?.({ uploadedFiles, totalFiles: uploads.length });
    },
    { concurrency },
  );
}

async function uploadPresignedAsset(
  upload: PresignedAssetUpload,
  assets: AssetManifestResult,
): Promise<void> {
  const entry = assets.manifest[upload.path];
  const file = entry && assets.filesByHash.get(entry.hash);
  if (!file) {
    throw new InternalError(
      `Server requested upload of unknown asset path: ${upload.path}`,
    );
  }
  await putPresigned(upload, file.absolutePath);
}

/**
 * PUT one file to the URL the server signed for it. Which file that is, is the
 * caller's to decide: the site lane resolves it by path, the version lane by
 * the order it declared, because a version can declare two sets whose paths
 * overlap.
 */
export async function putPresigned(
  upload: PresignedAssetUpload,
  absolutePath: string,
): Promise<void> {
  await putPresignedBody(upload, new Uint8Array(await readFile(absolutePath)));
}

/**
 * {@link putPresigned} for bytes already in memory — a compiled module, which
 * never was a file.
 *
 * `what` names the upload in an error. `signal` and `timeout` let a caller
 * bound an upload that must never hold the rest of a deploy up (a source map):
 * `timeout` replaces an attempt's, and `signal` ends the attempts and the waits
 * between them. The default is an asset's, {@link uploadAttemptTimeout} for the
 * body, with the shared retries.
 */
export async function putPresignedBody(
  upload: PresignedAssetUpload,
  body: Uint8Array,
  options: { what?: string; signal?: AbortSignal; timeout?: number } = {},
): Promise<void> {
  const {
    what = "uploading static assets",
    signal,
    timeout = uploadAttemptTimeout(body.byteLength),
  } = options;
  try {
    await ky.put(upload.url, {
      signal,
      body,
      headers: {
        // The server signed these exact values into the URL — deriving our own
        // would 403 on any mapping difference, and the checksum is what makes
        // S3 refuse a body other than the one that was declared.
        "Content-Type": upload.contentType,
        ...(upload.checksumSha256
          ? { "x-amz-checksum-sha256": upload.checksumSha256 }
          : {}),
      },
      timeout,
      retry: UPLOAD_RETRY,
    });
  } catch (error) {
    throw await uploadError(error, what);
  }
}
