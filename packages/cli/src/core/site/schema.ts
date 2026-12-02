import { z } from "zod";
import type { SourceMapUpload } from "@/core/version/schema.js";
import { SourceMapUploadSchema } from "@/core/version/schema.js";

/**
 * Response from the deploy API endpoint.
 */
export const DeployResponseSchema = z
  .object({
    app_url: z.url(),
  })
  .transform((data) => ({
    appUrl: data.app_url,
  }));

export type DeployResponse = z.infer<typeof DeployResponseSchema>;

export const PublishedUrlResponseSchema = z.object({
  url: z.string(),
});

export type ModuleType = "esm" | "sourcemap" | "wasm" | "text" | "data";

export interface WorkerModule {
  /** Path relative to the wrangler config dir, forward slashes. */
  name: string;
  absolutePath: string;
  size: number;
  type: ModuleType;
}

/** Manifest entry keyed by URL-ish path ("/index.html"). */
export interface AssetManifestEntry {
  hash: string;
  size: number;
}

export interface AssetFile {
  absolutePath: string;
  hash: string;
  size: number;
  contentType: string;
}

export interface AssetManifestResult {
  manifest: Record<string, AssetManifestEntry>;
  filesByHash: Map<string, AssetFile>;
}

export interface AssetUploadProgress {
  uploadedFiles: number;
  totalFiles: number;
}

export interface DeploymentProgress {
  onWarning?: (message: string) => void;
  onAssets?: (info: { totalAssets: number; newAssets: number }) => void;
  onAssetUpload?: (progress: AssetUploadProgress) => void;
  onWorker?: (info: { moduleCount: number }) => void;
  /** Counts the private source maps that landed, of those signed. */
  onSourceMapUpload?: (progress: AssetUploadProgress) => void;
}

/**
 * Request payload for POST deployments (sent as snake_case JSON). `config` is
 * what selects the deploy target server-side: a worker config means a
 * Cloudflare deployment, no `config` field at all a static-site deployment.
 */
export interface CreateDeploymentRequest {
  git_hash: string;
  config?: {
    main: string;
    compatibility_date: string | null;
    compatibility_flags: string[];
    assets: {
      html_handling?: string;
      not_found_handling?: string;
      run_worker_first?: boolean;
    } | null;
  };
  asset_manifest: Record<string, AssetManifestEntry>;
  /**
   * Replace the build the commit already has. Without it the server keeps that
   * build: the same build deploys as a no-op, a different one is refused.
   */
  overwrite?: boolean;
  /**
   * The build's private source maps, each named by the deployed file it maps.
   * Sent only when there is one to declare, so a build without maps sends what
   * it always did.
   */
  source_maps?: Array<{ bundle: string; size: number; digest: string }>;
}

export interface PresignedAssetUpload {
  path: string;
  /** Content-Type signed into the URL — the PUT must send it verbatim. */
  contentType: string;
  contentLength: number;
  /** Presigned S3 URL — the URL itself is the credential. */
  url: string;
  /**
   * Base64 sha256 the server signed in, when it signed one. Sent as
   * `x-amz-checksum-sha256`, which is what makes S3 itself reject a body that
   * is not the declared one. Absent on the legacy static lane, whose URLs pin
   * only type and length.
   */
  checksumSha256?: string;
}

/**
 * The `cf` arm's upload target. Exactly one bucket reply carries the completion
 * token finalize wants back: the server decides completeness by manifest
 * membership ("every file in the manifest has been uploaded"), so the token
 * goes to whichever request completes the set — NOT to the last bucket in this
 * array. Buckets upload concurrently, so read the token opportunistically from
 * whichever reply carries one; indexing the final bucket would usually read an
 * empty result and throw away a token already in hand.
 */
export interface CfAssetUploads {
  type: "cf";
  url: string;
  /** Upload-session token — sent as `Authorization: Bearer`. */
  jwt: string;
  /** Asset hashes grouped by Cloudflare, one POST per bucket. */
  buckets: string[][];
}

export interface S3AssetUploads {
  type: "s3";
  uploads: PresignedAssetUpload[];
}

/**
 * The server's refusal of a static deploy for a commit that already has a
 * different build, sent without `overwrite`.
 */
export const DeploymentExistsRefusalSchema = z.object({
  error: z.object({ code: z.literal("deployment_already_exists") }),
});

/**
 * `asset_uploads` says where the assets still owed should go, discriminated on
 * `type` — `cf` when the request carried a worker config, `s3` when it carried
 * none — and is null when nothing is owed.
 */
export const CreateDeploymentResponseSchema = z
  .object({
    deployment_id: z.string(),
    session_id: z.string(),
    asset_uploads: z
      .discriminatedUnion("type", [
        z.object({
          type: z.literal("cf"),
          url: z.string(),
          jwt: z.string(),
          buckets: z.array(z.array(z.string())),
        }),
        z.object({
          type: z.literal("s3"),
          uploads: z.array(
            z.object({
              path: z.string(),
              content_type: z.string(),
              content_length: z.number(),
              url: z.string(),
            }),
          ),
        }),
      ])
      .nullable()
      .optional(),
    // Absent on a server predating staged entry points, where finalize is still
    // the only thing that writes index.html.
    index_html_staged: z.boolean().optional().default(false),
    // One per declared map the server accepted. Absent from a server that
    // predates them, and from a create that declared none.
    source_map_uploads: z.array(SourceMapUploadSchema).optional().default([]),
  })
  .transform(
    (
      data,
    ): {
      deploymentId: string;
      sessionId: string;
      assetUploads: CfAssetUploads | S3AssetUploads | null;
      indexHtmlStaged: boolean;
      sourceMapUploads: SourceMapUpload[];
    } => ({
      deploymentId: data.deployment_id,
      sessionId: data.session_id,
      indexHtmlStaged: data.index_html_staged,
      sourceMapUploads: data.source_map_uploads,
      assetUploads:
        data.asset_uploads == null
          ? null
          : data.asset_uploads.type === "cf"
            ? data.asset_uploads
            : {
                type: "s3",
                uploads: data.asset_uploads.uploads.map((upload) => ({
                  path: upload.path,
                  contentType: upload.content_type,
                  contentLength: upload.content_length,
                  url: upload.url,
                })),
              },
    }),
  );

export type CreateDeploymentResponse = z.infer<
  typeof CreateDeploymentResponseSchema
>;

export const AssetUploadResponseSchema = z.looseObject({
  result: z
    .looseObject({ jwt: z.string().nullable().optional() })
    .nullable()
    .optional(),
});

export const FinalizeDeploymentResponseSchema = z
  .object({
    deployment_id: z.string(),
  })
  .transform((data) => ({
    deploymentId: data.deployment_id,
  }));

export type FinalizeDeploymentResponse = z.infer<
  typeof FinalizeDeploymentResponseSchema
>;

/** A commit's build now serving production, and where when it could be looked up. */
export interface PublishedDeployment {
  gitHash: string;
  appUrl?: string;
}
