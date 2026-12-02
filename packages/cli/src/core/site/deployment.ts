import { readFile } from "node:fs/promises";
import { join } from "node:path";
import pMap from "p-map";
import { InvalidInputError } from "@/core/errors.js";
import { getAppContext } from "@/core/project/app-config.js";
import type {
  SourceMapArtifact,
  SourceMapUpload,
} from "@/core/version/schema.js";
import {
  collectSourceMaps,
  declaredSourceMap,
  isInsideSourceMaps,
  pairSourceMapUploads,
  putSourceMap,
} from "@/core/version/source-maps.js";
import type { FinalizePayload } from "./api.js";
import { createDeployment, finalizeDeployment } from "./api.js";
import { resolveFullStackBuild } from "./full-stack.js";
import { buildAssetManifest } from "./manifest.js";
import type {
  AssetManifestResult,
  CreateDeploymentRequest,
  DeploymentProgress,
  WorkerModule,
} from "./schema.js";
import {
  DEFAULT_UPLOAD_CONCURRENCY,
  uploadDeploymentAssets,
} from "./upload.js";
import type { ResolvedWranglerConfig } from "./wrangler-config.js";

type WorkerConfig = NonNullable<CreateDeploymentRequest["config"]>;

interface WorkerBuild {
  config: WorkerConfig;
  modules: WorkerModule[];
  /** The worker's own assets directory, which supersedes site.outputDirectory. */
  assetsDir: string | null;
}

const NO_ASSETS: AssetManifestResult = { manifest: {}, filesByHash: new Map() };

/**
 * Deploy a build for a commit through the deployments API: hash its static
 * assets into a manifest, create the deployment at the commit's address, upload
 * whichever assets the server asks for, and finalize.
 *
 * Whether the build carries a user worker changes only what this sends. A
 * worker's config goes on the create call — which is also what makes the server
 * store the assets on Cloudflare rather than S3 — and its modules complete the
 * deployment at finalize; with no worker, create carries no config and the
 * index.html sentinel completes it.
 *
 * The build's private source maps, when `@base44/vite-plugin` left them in
 * `.base44/source-maps/`, are declared on create by the deployed file each maps
 * and PUT to the URLs the server signs, before finalize. A map is never a
 * reason to fail a deploy: one that is left out or does not land is a warning.
 *
 * Builds only — nothing here publishes. What production serves is decided by
 * the platform publish flow.
 */
export async function deployToDeployments(options: {
  projectRoot: string;
  /** Static output directory from the app config, when it has one. */
  outputDir: string | null;
  gitHash: string;
  concurrency?: number;
  /** Replace the build the commit already has (static builds only). */
  overwrite?: boolean;
  progress?: DeploymentProgress;
}): Promise<{ deploymentId: string; gitHash: string }> {
  const { projectRoot, outputDir, gitHash, concurrency, overwrite, progress } =
    options;

  const worker = await resolveWorkerBuild(projectRoot, progress);
  const assetsDir = worker ? worker.assetsDir : outputDir;
  // Private maps are never assets, even when an assets directory that is the
  // project root walks straight into them.
  const assets = assetsDir
    ? await buildAssetManifest(assetsDir, getAppContext().id, {
        exclude: (absolutePath) =>
          isInsideSourceMaps(projectRoot, absolutePath),
      })
    : NO_ASSETS;

  // Checked before the create call so a build that cannot be completed fails
  // before any upload work — the bytes are only read if finalize carries them.
  if (!worker) {
    requireStaticEntryPoint(assetsDir, assets);
  }

  const sourceMaps = await collectDeployedSourceMaps(
    projectRoot,
    assets,
    progress,
  );

  const created = await createDeployment({
    git_hash: gitHash,
    config: worker?.config,
    asset_manifest: assets.manifest,
    overwrite,
    // Only when there is a map to declare: a build without any sends exactly
    // the request it always did.
    ...(sourceMaps ? { source_maps: sourceMaps.map(declaredSourceMap) } : {}),
  });

  const completionJwt = await uploadDeploymentAssets(
    created.assetUploads,
    assets,
    { concurrency, progress },
  );
  // Before finalize, which stores the maps that landed by then.
  await uploadSourceMaps(sourceMaps, created.sourceMapUploads, {
    concurrency,
    progress,
  });

  const completion: FinalizePayload = worker
    ? { kind: "worker", modules: worker.modules, completionJwt }
    : await resolveStaticCompletion(assetsDir, assets, created.indexHtmlStaged);

  if (completion.kind === "worker") {
    progress?.onWorker?.({ moduleCount: completion.modules.length });
  }
  const finalized = await finalizeDeployment(
    created.deploymentId,
    created.sessionId,
    completion,
  );

  return { deploymentId: finalized.deploymentId, gitHash };
}

/**
 * The maps to declare, matched against the files this deployment serves — its
 * manifest's paths, which for a Worker build are its assets directory's — or
 * `undefined` when there are none, an empty manifest included.
 */
async function collectDeployedSourceMaps(
  projectRoot: string,
  assets: AssetManifestResult,
  progress?: DeploymentProgress,
): Promise<SourceMapArtifact[] | undefined> {
  const maps = await collectSourceMaps(
    projectRoot,
    Object.keys(assets.manifest).map((path) => path.replace(/^\//, "")),
    { onWarning: progress?.onWarning },
  );
  return maps && maps.length > 0 ? maps : undefined;
}

/**
 * PUT each map the server signed, at the deploy's upload concurrency. A map it
 * signed nothing for was left out and is skipped; one that fails to land is a
 * warning, and finalize records it as omitted.
 */
async function uploadSourceMaps(
  sourceMaps: SourceMapArtifact[] | undefined,
  uploads: SourceMapUpload[],
  options: { concurrency?: number; progress?: DeploymentProgress },
): Promise<void> {
  const { progress } = options;
  if (!sourceMaps) return;
  const puts = pairSourceMapUploads(sourceMaps, uploads, {
    leftOutBecause:
      "too large, past the build's allowance, naming no deployed file, or already stored for this build",
    onWarning: progress?.onWarning,
  });
  let uploadedFiles = 0;
  await pMap(
    puts,
    async (put) => {
      if (await putSourceMap(put, progress?.onWarning)) {
        uploadedFiles++;
        progress?.onSourceMapUpload?.({
          uploadedFiles,
          totalFiles: puts.length,
        });
      }
    },
    { concurrency: options.concurrency ?? DEFAULT_UPLOAD_CONCURRENCY },
  );
}

async function resolveWorkerBuild(
  projectRoot: string,
  progress?: DeploymentProgress,
): Promise<WorkerBuild | null> {
  const built = await resolveFullStackBuild(projectRoot);
  if (!built) {
    return null;
  }

  const { config, modules, assetsDir } = built;
  return {
    config: {
      main: config.main,
      compatibility_date: config.compatibilityDate,
      compatibility_flags: config.compatibilityFlags,
      assets: buildAssetsConfig(config.assetsConfig, progress),
    },
    modules,
    assetsDir,
  };
}

/**
 * A static build is addressed by its entry point, so one without an index.html
 * at its root is broken — or the configured outputDirectory points at the wrong
 * place. Checked against the manifest, which is already built.
 */
function requireStaticEntryPoint(
  assetsDir: string | null,
  assets: AssetManifestResult,
): string {
  if (!assetsDir || !assets.manifest["/index.html"]) {
    throw new InvalidInputError(
      `No index.html found in "${assetsDir ?? "the site output directory"}" — a static site needs one at the output directory root.`,
    );
  }
  return assetsDir;
}

/**
 * How a static build completes. A current server stages the entry point with
 * the other presigned uploads and copies it in, so finalize sends nothing;
 * older ones still expect the bytes in the request body.
 */
async function resolveStaticCompletion(
  assetsDir: string | null,
  assets: AssetManifestResult,
  indexHtmlStaged: boolean,
): Promise<FinalizePayload> {
  if (indexHtmlStaged) return { kind: "static-staged" };
  const dir = requireStaticEntryPoint(assetsDir, assets);
  return {
    kind: "static-inline",
    indexHtml: new Uint8Array(await readFile(join(dir, "index.html"))),
  };
}

/**
 * The subset of the wrangler assets config the deployments API accepts. The
 * unsupported fields would change runtime behavior if dropped silently, so each
 * drop is surfaced as a warning.
 */
function buildAssetsConfig(
  assetsConfig: ResolvedWranglerConfig["assetsConfig"],
  progress?: DeploymentProgress,
): WorkerConfig["assets"] {
  if (!assetsConfig) return null;

  if (assetsConfig.headers || assetsConfig.redirects) {
    progress?.onWarning?.(
      "_headers/_redirects files are not supported yet and were ignored for this deploy.",
    );
  }

  let runWorkerFirst: boolean | undefined;
  if (Array.isArray(assetsConfig.runWorkerFirst)) {
    progress?.onWarning?.(
      "'run_worker_first' route patterns are not supported yet and were ignored for this deploy.",
    );
  } else {
    runWorkerFirst = assetsConfig.runWorkerFirst;
  }

  return {
    html_handling: assetsConfig.htmlHandling,
    not_found_handling: assetsConfig.notFoundHandling,
    run_worker_first: runWorkerFirst,
  };
}
