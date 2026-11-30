import { dirname, join } from "node:path";
import type { Command } from "commander";
import type { CLIContext, RunCommandResult } from "@/cli/types.js";
import { Base44Command, confirmPush } from "@/cli/utils/index.js";
import { readProjectConfig } from "@/core/index.js";
import {
  FILE_BUCKETS_DIR,
  pushFileBuckets,
} from "@/core/resources/file-bucket/index.js";

interface PushOptions {
  yes?: boolean;
}

async function pushAction(
  { isNonInteractive, log, runTask, jsonMode }: CLIContext,
  options: PushOptions,
): Promise<RunCommandResult> {
  const { project, fileBuckets } = await readProjectConfig();
  const dir = join(dirname(project.configPath), FILE_BUCKETS_DIR);

  if (fileBuckets.length === 0) {
    // As with every resource, an empty local list removes nothing.
    const outroMessage = `No file buckets found in ${dir}; nothing pushed`;
    return jsonMode
      ? {
          outroMessage,
          stdout: `${JSON.stringify({ created: [], updated: [], deleted: [] }, null, 2)}\n`,
        }
      : { outroMessage };
  }

  log.info(
    `Found ${fileBuckets.length} file ${fileBuckets.length === 1 ? "bucket" : "buckets"} to push`,
  );

  const proceed = await confirmPush({
    isNonInteractive,
    yes: options.yes,
    log,
    warning:
      "This will replace all remote file buckets with your local ones and delete any not present locally (their stored files stay, under the closed default).",
  });
  if (!proceed) {
    return { outroMessage: "Push cancelled" };
  }

  const result = await runTask(
    "Pushing file buckets to Base44",
    () => pushFileBuckets(fileBuckets, dir),
    {
      successMessage: "File buckets pushed successfully",
      errorMessage: "Failed to push file buckets",
    },
  );

  if (jsonMode) {
    return {
      outroMessage: "File buckets pushed to Base44",
      stdout: `${JSON.stringify(result, null, 2)}\n`,
    };
  }

  if (result.created.length > 0)
    log.success(`Created: ${result.created.join(", ")}`);
  if (result.updated.length > 0)
    log.success(`Updated: ${result.updated.join(", ")}`);
  if (result.deleted.length > 0)
    log.warn(`Deleted: ${result.deleted.join(", ")}`);

  return { outroMessage: "File buckets pushed to Base44" };
}

export function getFileBucketsPushCommand(): Command {
  return new Base44Command("push")
    .description(
      "Push local file buckets to Base44 (replaces all remote file buckets)",
    )
    .option("-y, --yes", "Skip confirmation prompt")
    .action(pushAction);
}
