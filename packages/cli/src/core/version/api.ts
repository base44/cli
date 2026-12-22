import type { KyResponse, RetryOptions } from "ky";
import pMap from "p-map";
import type { ZodType } from "zod";
import { getAppClient } from "@/core/clients/index.js";
import {
  ApiError,
  InternalError,
  SchemaValidationError,
} from "@/core/errors.js";
import { putPresigned, putPresignedBody } from "@/core/site/upload.js";
import type { ResolvedAssetsConfig } from "@/core/site/wrangler-config.js";
import {
  declaredSourceMap,
  pairSourceMapUploads,
  undeclaredSourceMapsWarning,
  uploadSourceMaps,
} from "@/core/source-maps/upload.js";
import type {
  ActorArtifact,
  ArtifactFile,
  ArtifactSet,
  BackendBundleArtifact,
  CreatedVersion,
  CreateVersionProgress,
  EnvironmentResponse,
  RoutesArtifact,
  WorkerModuleArtifact,
} from "@/core/version/schema.js";
import {
  CreateVersionResponseSchema,
  DeclareVersionResponseSchema,
  EnvironmentResponseSchema,
} from "@/core/version/schema.js";

/**
 * Measured on the sandbox's pipe: 3 needed ~930s of the ~450s a build leaves for
 * a 25.5k-asset app; 16 failed a degraded pipe on 2026-07-02.
 */
export const DEFAULT_VERSION_UPLOAD_CONCURRENCY = 8;
export const MAX_VERSION_UPLOAD_CONCURRENCY = 16;

function declaredFile({ path, size, digest }: ArtifactFile) {
  return { path, size, digest };
}

function declaredModule(module: WorkerModuleArtifact) {
  return { ...declaredFile(module), type: module.type };
}

function declaredBundle({
  size,
  digest,
  functions,
  wrapper,
}: BackendBundleArtifact) {
  return {
    module: { size, digest },
    functions,
    wrapper: {
      secrets: wrapper.secrets,
      post_response_telemetry: wrapper.postResponseTelemetry,
      static_egress: wrapper.staticEgress,
    },
  };
}

/** The name is the folder's and also the Durable Object class, so no class
 * name is declared. */
function declaredActor({
  name,
  entry,
  source,
  size,
  digest,
  staticEgress,
}: ActorArtifact) {
  return {
    name,
    entry,
    source,
    module: { size, digest },
    static_egress: staticEgress,
  };
}

/** Back in the wire's snake_case, with nothing unstated filled in. */
function declaredRoutes({
  pages,
  home,
  entityPages,
  entityFreePaths,
}: RoutesArtifact) {
  return {
    pages: pages.map(
      ({ path, name, file, requiresAuth, binding, segmentValues }) => ({
        path,
        name,
        file,
        ...(requiresAuth ? { requires_auth: true } : {}),
        ...(binding
          ? {
              binding: {
                entity: binding.entity,
                param: binding.param,
                field: binding.field,
                ...(binding.extraParams
                  ? { extra_params: binding.extraParams }
                  : {}),
              },
            }
          : {}),
        ...(segmentValues ? { segment_values: segmentValues } : {}),
      }),
    ),
    home,
    ...(entityPages ? { entity_pages: entityPages } : {}),
    ...(entityFreePaths ? { entity_free_paths: entityFreePaths } : {}),
  };
}

/** The path the server stages an actor's module at, which the client knows in
 * advance — unlike a bundle's. */
function actorUploadPath(actor: ActorArtifact): string {
  return `actors/${actor.name}.mjs`;
}

/**
 * Wrangler's own `assets` block, back in its own snake_case. The FIELDS are
 * theirs; what contains them is ours, named for what it decides.
 *
 * A config that states no setting collapses to `null`, the same as no config at
 * all: a bare `assets: { directory }` and an absent block describe the identical
 * Worker, and recording them apart would split one version into two.
 */
function declaredServingConfig(config: ResolvedAssetsConfig | null) {
  const stated = {
    html_handling: config?.htmlHandling ?? null,
    not_found_handling: config?.notFoundHandling ?? null,
    run_worker_first: config?.runWorkerFirst ?? null,
    headers: config?.headers ?? null,
    redirects: config?.redirects ?? null,
  };
  return Object.values(stated).every((v) => v === null) ? null : stated;
}

async function post(
  path: string,
  json: unknown,
  doing: string,
): Promise<KyResponse> {
  try {
    return await getAppClient().post(path, { json, timeout: 180_000 });
  } catch (error) {
    throw await ApiError.fromHttpError(error, doing);
  }
}

/**
 * Ky retries neither PATCH nor a POST by default, and rightly: a repeat is a
 * second request unless something makes it the same one. An idempotency key is
 * exactly that — the server answers a repeated key with the publication it
 * already made — so retrying is only safe WITH one, and this is only ever
 * passed then.
 */
const KEYED_RETRY: RetryOptions = {
  limit: 3,
  methods: ["patch"],
  statusCodes: [408, 500, 502, 503, 504],
  // The case the key exists for, and the one ky skips by default: our own
  // deadline expiring says nothing about whether the server committed. HTTP 408
  // above is the server reporting a timeout; this is the client giving up on a
  // request that may well have landed.
  retryOnTimeout: true,
};

async function patch(
  path: string,
  json: unknown,
  doing: string,
  retry?: RetryOptions,
): Promise<KyResponse> {
  try {
    return await getAppClient().patch(path, {
      json,
      timeout: 180_000,
      ...(retry ? { retry } : {}),
    });
  } catch (error) {
    throw await ApiError.fromHttpError(error, doing);
  }
}

function parse<T>(schema: ZodType<T>, body: unknown, what: string): T {
  const result = schema.safeParse(body);
  if (!result.success) {
    throw new SchemaValidationError(
      `Invalid ${what} response from server`,
      result.error,
    );
  }
  return result.data;
}

/**
 * Declare, upload, then commit — in that order, so an interrupted run leaves
 * staged objects that expire rather than a version naming files that are gone.
 */
export async function createVersion(
  artifacts: ArtifactSet,
  options: {
    sourceCommit?: string;
    concurrency?: number;
    progress?: CreateVersionProgress;
    /** Hears a source map that did not upload, which fails nothing. */
    onWarning?: (message: string) => void;
  } = {},
): Promise<CreatedVersion> {
  const declared = parse(
    DeclareVersionResponseSchema,
    await (
      await post(
        "versions",
        {
          assets: artifacts.assets.map(declaredFile),
          ...(artifacts.siteWorker
            ? {
                site_worker: {
                  main: artifacts.siteWorker.main,
                  modules: artifacts.siteWorker.modules.map(declaredModule),
                  compatibility_date: artifacts.siteWorker.compatibilityDate,
                  compatibility_flags: artifacts.siteWorker.compatibilityFlags,
                  serving_config: declaredServingConfig(
                    artifacts.siteWorker.servingConfig,
                  ),
                },
              }
            : {}),
          backend_bundles: artifacts.backendBundles.map(declaredBundle),
          actors: artifacts.actors.map(declaredActor),
          entities: artifacts.entities,
          agents: artifacts.agents,
          mcp_config: artifacts.mcpConfig,
          agent_skills: artifacts.agentSkills,
          emails: artifacts.emails,
          workflows: artifacts.workflows,
          // Only while BASE44_FILE_BUCKETS is on, and then always — `{}` for
          // none — so a version never deletes an app's buckets by omission.
          ...(artifacts.fileBuckets
            ? { file_buckets: artifacts.fileBuckets }
            : {}),
          ...(artifacts.routes
            ? { routes: declaredRoutes(artifacts.routes) }
            : {}),
          // Only when the build left a manifest, even an empty one: the server
          // forbids unknown fields, so a platform that predates maps must never
          // see this one, and `[]` is how it tells "no maps" from "mode off".
          ...(artifacts.sourceMaps
            ? { source_maps: artifacts.sourceMaps.map(declaredSourceMap) }
            : {}),
          source_commit: options.sourceCommit,
        },
        "declaring a version",
      )
    ).json(),
    "declare",
  );
  const uploadStartedAt = performance.now();

  // Paired by POSITION, in the order the server signed them: assets and modules
  // are separate namespaces, so the two may share a path. Each bundle's module
  // follows them, at a path the server names, and then each actor's — last, so
  // an app gaining actors moves no slot the others had.
  const declaredFiles = [
    ...artifacts.assets,
    ...(artifacts.siteWorker?.modules ?? []),
  ];
  const actorsAt = declaredFiles.length + artifacts.backendBundles.length;
  const slotCount = actorsAt + artifacts.actors.length;

  // Paired by BUNDLE. This server refuses a declaration with a field it
  // predates, so one that signed nothing did take the maps, and refused them.
  // A map it already stores is signed too, and is neither put nor left out.
  const {
    puts: mapUploads,
    stored: storedMaps,
    leftOut,
    undeclared,
  } = pairSourceMapUploads(artifacts.sourceMaps, declared.sourceMapUploads);
  if (undeclared.length > 0) {
    options.onWarning?.(undeclaredSourceMapsWarning(undeclared));
  }
  // Said once, as a count: the platform already recorded why each was left
  // out, and without this a later unmapped stack trace has no visible cause.
  if (leftOut > 0) {
    options.onWarning?.(
      `${leftOut} of ${artifacts.sourceMaps?.length} source maps were not accepted (too large, past the build's allowance, or a Worker version's), so their bundles have no map.`,
    );
  }

  if (declared.uploads.length !== slotCount) {
    throw new InternalError(
      `Declared ${slotCount} files but the server signed ${declared.uploads.length} upload URLs.`,
    );
  }
  // Necessary, not sufficient — but it catches an order drift here rather than
  // as an S3 checksum rejection part way through the uploads.
  const drifted = declaredFiles.findIndex(
    (file, index) => declared.uploads[index].path !== file.path,
  );
  if (drifted !== -1) {
    throw new InternalError(
      `Upload ${drifted} is signed for ${declared.uploads[drifted].path}, but that slot declared ${declaredFiles[drifted].path}.`,
    );
  }
  const actorDrifted = artifacts.actors.findIndex(
    (actor, index) =>
      declared.uploads[actorsAt + index].path !== actorUploadPath(actor),
  );
  if (actorDrifted !== -1) {
    throw new InternalError(
      `Upload ${actorsAt + actorDrifted} is signed for ${declared.uploads[actorsAt + actorDrifted].path}, but that slot declared the actor ${artifacts.actors[actorDrifted].name}.`,
    );
  }

  // Every slot is signed, a stored one too, so the checks above hold either
  // way. A slot the app already has gets no PUT — finalize accepts it with
  // nothing staged — and the progress counts only what actually goes up.
  const puts = declared.uploads.flatMap((upload, index) =>
    upload.stored ? [] : [{ upload, index }],
  );
  const totalFiles = puts.length + mapUploads.length;
  options.progress?.onDeclared?.({ fileCount: totalFiles });
  const stored = [
    ...declared.uploads.filter((upload) => upload.stored),
    ...storedMaps.map(({ upload }) => upload),
  ];
  let uploadedFiles = 0;
  let bytesUploaded = 0;
  const uploaded = (contentLength: number) => {
    uploadedFiles++;
    bytesUploaded += contentLength;
    options.progress?.onUpload?.({ uploadedFiles, totalFiles });
  };

  const concurrency = options.concurrency ?? DEFAULT_VERSION_UPLOAD_CONCURRENCY;
  await pMap(
    puts,
    async ({ upload, index }) => {
      if (index < declaredFiles.length) {
        await putPresigned(upload, declaredFiles[index].absolutePath);
      } else if (index < actorsAt) {
        await putPresignedBody(
          upload,
          artifacts.backendBundles[index - declaredFiles.length].module,
        );
      } else {
        await putPresignedBody(
          upload,
          artifacts.actors[index - actorsAt].module,
        );
      }
      uploaded(upload.contentLength);
    },
    { concurrency },
  );
  // After everything the version needs, at the same concurrency, and within a
  // deadline of their own, so a slow pipe can never cost the publish. A map is
  // counted only when it landed.
  await uploadSourceMaps(mapUploads, {
    concurrency,
    onWarning: options.onWarning,
    onUploaded: ({ upload }) => uploaded(upload.contentLength),
  });
  // Taken before finalize, so the time is the upload phase alone.
  const uploadStats = {
    filesUploaded: uploadedFiles,
    filesStored: stored.length,
    bytesUploaded,
    bytesStored: stored.reduce(
      (sum, { contentLength }) => sum + contentLength,
      0,
    ),
    durationMs: Math.round(performance.now() - uploadStartedAt),
  };

  const created = parse(
    CreateVersionResponseSchema,
    await (
      await post(
        `versions/${encodeURIComponent(declared.sessionId)}/finalize`,
        {},
        "creating a version",
      )
    ).json(),
    "create version",
  );
  return { ...created, upload: uploadStats };
}

/**
 * Point an environment at a recorded version. An environment serves one version,
 * so this is a pointer edit, not a deployment — and an older version is the
 * rollback.
 */
export async function setEnvironmentVersion(
  environment: string,
  versionId: string,
  options: { idempotencyKey?: string } = {},
): Promise<EnvironmentResponse> {
  return parse(
    EnvironmentResponseSchema,
    await (
      await patch(
        `environments/${encodeURIComponent(environment)}`,
        {
          version_id: versionId,
          ...(options.idempotencyKey
            ? { idempotency_key: options.idempotencyKey }
            : {}),
        },
        "setting the environment's version",
        // Same body, same key, so a lost response is replayed into the answer
        // the server already committed rather than reported as a failure.
        options.idempotencyKey ? KEYED_RETRY : undefined,
      )
    ).json(),
    "environment",
  );
}
