import { pathExists } from "@/core/utils/fs.js";
import { isInsideSourceMaps } from "@/core/version/source-maps.js";
import { collectModules } from "./modules.js";
import type { WorkerModule } from "./schema.js";
import type { ResolvedWranglerConfig } from "./wrangler-config.js";
import {
  detectFullStackArtifact,
  resolveWranglerConfig,
} from "./wrangler-config.js";

export interface FullStackBuild {
  config: ResolvedWranglerConfig;
  modules: WorkerModule[];
  /**
   * Where the Worker serves assets from, confirmed to exist. `null` is a Worker
   * that answers every path itself — a complete app, not a broken build.
   */
  assetsDir: string | null;
}

/**
 * The full-stack artifact this build left behind, or `null` for a plain static
 * site. ONE reader for both lanes — two would eventually disagree about the
 * same directory.
 */
export async function resolveFullStackBuild(
  projectRoot: string,
): Promise<FullStackBuild | null> {
  const redirectPath = await detectFullStackArtifact(projectRoot);
  if (!redirectPath) {
    return null;
  }

  const config = await resolveWranglerConfig(redirectPath);
  return {
    config,
    // The private maps are never modules, even in a Worker directory that is
    // the project root and so walks into them.
    modules: await collectModules(config, {
      exclude: (absolutePath) => isInsideSourceMaps(projectRoot, absolutePath),
    }),
    assetsDir:
      config.assetsDirectory && (await pathExists(config.assetsDirectory))
        ? config.assetsDirectory
        : null,
  };
}
