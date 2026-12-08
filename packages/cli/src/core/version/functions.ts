import { createHash } from "node:crypto";
import { relative } from "node:path";
import {
  type AppFunctionInput,
  cfwBundleInput,
  compileFunctionShards,
  type ShardBuildFailure,
  type ShardPolicy,
} from "@base44/functions-compiler";
import pMap from "p-map";
import {
  DependencyNotFoundError,
  InternalError,
  InvalidInputError,
} from "@/core/errors.js";
import { readAllFunctions } from "@/core/resources/function/config.js";
import type { BackendFunction } from "@/core/resources/function/schema.js";
import { readTextFile } from "@/core/utils/fs.js";
import type { BackendBundleArtifact } from "@/core/version/schema.js";

/**
 * apper's production defaults with Worker sharding off: one shard holding every
 * function, halved only when its module is over the compressed cap. Fixed here
 * rather than asked of the platform — they are the same for every app.
 */
const SHARD_POLICY: ShardPolicy = {
  shardSize: 100,
  globalShardSize: 100,
  maxShards: 1,
  gzipCapBytes: 9_500_000,
};

/**
 * Off, the production baseline: it changes the emitted bytes, and is the same
 * for every app. The secrets mode is not fixed — it follows the app's plan, so
 * the caller states it.
 */
const POST_RESPONSE_TELEMETRY = false;

/**
 * The compiler is bundled, but runs on esbuild and @deno/loader — the external
 * runtime packages the standalone binary cannot carry, which the compiler
 * itself imports only when it compiles.
 */
export async function requireCompilerRuntime(
  what = "Backend functions",
): Promise<void> {
  try {
    await Promise.all([import("esbuild"), import("@deno/loader")]);
  } catch (error) {
    throw new DependencyNotFoundError(
      `${what} cannot be compiled by this installation of the CLI.`,
      {
        hints: [{ message: "Install the CLI from npm: npm install -g base44" }],
        cause: error instanceof Error ? error : undefined,
      },
    );
  }
}

/** Project-relative and forward-slashed: the path the platform stores, and so
 * the one a multi-file function compiles under. */
function projectPath(root: string, absolutePath: string): string {
  return relative(root, absolutePath).split(/[/\\]/).join("/");
}

/** What to compile, and the entry file as written — the source the platform
 * shows for a function, which no compiled module carries. */
async function compilerInput(
  root: string,
  fn: BackendFunction,
): Promise<{ input: AppFunctionInput; source: string }> {
  const backendFiles: Record<string, string> = {};
  for (const filePath of fn.filePaths) {
    backendFiles[projectPath(root, filePath)] = await readTextFile(filePath);
  }
  const source = await readTextFile(fn.entryPath);
  const { entry, files } = await cfwBundleInput(
    projectPath(root, fn.entryPath),
    source,
    backendFiles,
  );
  return { input: { name: fn.name, entry, files }, source };
}

export function describeFailure(failure: ShardBuildFailure): string {
  const where = failure.function ? `${failure.function}: ` : "";
  const errors = (failure.errors ?? []).map((e) =>
    e.file ? `${e.file}:${e.line ?? 0} ${e.message}` : e.message,
  );
  return [`${where}${failure.message}`, ...errors].join("\n  ");
}

export function sha256(bytes: Uint8Array): string {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

/**
 * Every backend function, compiled into the Worker shards the platform deploys
 * as they are. A function that fails to compile fails the whole set: a version
 * without it would describe the app without it, and its deploy would remove it.
 */
export async function compileBackendBundles(
  root: string,
  functionsDir: string,
  options: {
    /**
     * Compile each shard to fetch its secrets at runtime (`blob_pull`) rather
     * than receive them as bindings. A plan with secure secrets requires it,
     * and the platform refuses a version whose bundles were compiled otherwise.
     */
    runtimeSecrets?: boolean;
  } = {},
): Promise<BackendBundleArtifact[]> {
  const functions = await readAllFunctions(functionsDir);
  if (functions.length === 0) {
    return [];
  }

  await requireCompilerRuntime();
  // By name: one shard compiles in the order it is given, and that order is
  // in the bytes — a filesystem walk's order would mint versions for nothing.
  const sorted = [...functions].sort((a, b) => (a.name < b.name ? -1 : 1));
  const compiled = await pMap(sorted, (fn) => compilerInput(root, fn), {
    concurrency: 8,
  });
  const declared = new Map(
    compiled.map(({ input, source }) => [
      input.name,
      { name: input.name, entry: input.entry, source },
    ]),
  );

  const runtimeSecrets = options.runtimeSecrets ?? false;
  const built = await compileFunctionShards(
    compiled.map(({ input }) => input),
    SHARD_POLICY,
    { runtimeSecrets, postResponseTelemetry: POST_RESPONSE_TELEMETRY },
  );
  if (!built.ok) {
    throw new InvalidInputError(
      `Backend functions failed to compile (${built.failures.length} error${built.failures.length === 1 ? "" : "s"}).`,
      { details: built.failures.map(describeFailure) },
    );
  }
  // The wrapper is declared as the compiler reported it, and the platform
  // places the module in the mode it states — so a shard in any other mode
  // than the one asked for must never reach a declaration.
  const secrets = runtimeSecrets ? "blob_pull" : "binding";
  const astray = built.shards.find(
    (shard) => shard.wrapper.secrets !== secrets,
  );
  if (astray) {
    throw new InternalError(
      `Backend functions were compiled for ${secrets} secrets, but a shard came out as ${astray.wrapper.secrets}.`,
    );
  }

  return built.shards.map((shard) => {
    const module = new TextEncoder().encode(shard.module);
    return {
      module,
      size: module.byteLength,
      digest: sha256(module),
      functions: shard.functions.map((name) => declared.get(name)!),
      wrapper: shard.wrapper,
    };
  });
}
