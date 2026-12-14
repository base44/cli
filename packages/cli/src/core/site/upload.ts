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
 */
const UPLOAD_RETRY = {
  limit: MAX_UPLOAD_ATTEMPTS - 1,
  delay: (attempt: number) => RETRY_BASE_DELAY_MS * 2 ** (attempt - 1),
} as const;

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
  const formData = await buildBucketForm(bucket, filesByHash);

  let response: KyResponse;
  try {
    response = await ky.post(target.url, {
      searchParams: { base64: "true" },
      headers: { Authorization: `Bearer ${target.jwt}` },
      body: formData,
      timeout: 120_000,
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
    // Name the host: a network policy that blocks it fails here with only
    // "fetch failed", after entities were pushed and the site was built.
    throw await ApiError.fromHttpError(
      error,
      `uploading assets to Cloudflare (${new URL(target.url).host})`,
    );
  }

  const parsed = AssetUploadResponseSchema.safeParse(await response.json());
  const jwt = parsed.success ? parsed.data.result?.jwt : null;
  return jwt || null;
}

async function buildBucketForm(
  bucket: string[],
  filesByHash: Map<string, AssetFile>,
): Promise<FormData> {
  const formData = new FormData();

  for (const hash of bucket) {
    const file = filesByHash.get(hash);
    if (!file) {
      throw new InternalError(
        `Server requested upload of unknown asset hash: ${hash}`,
      );
    }
    const content = await readFile(file.absolutePath);
    formData.append(
      hash,
      new File([content.toString("base64")], hash, { type: file.contentType }),
    );
  }

  return formData;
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
 * bound an upload that must never hold the rest of a deploy up (a source map);
 * the default is an asset's: 120s an attempt, with the shared retries.
 */
export async function putPresignedBody(
  upload: PresignedAssetUpload,
  body: Uint8Array,
  options: { what?: string; signal?: AbortSignal; timeout?: number } = {},
): Promise<void> {
  const {
    what = "uploading static assets",
    signal,
    timeout = 120_000,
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
    throw await ApiError.fromHttpError(error, what);
  }
}
