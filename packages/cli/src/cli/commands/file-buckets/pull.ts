import { dirname, join } from "node:path";
import type { Command } from "commander";
import type { CLIContext, RunCommandResult } from "@/cli/types.js";
import { Base44Command } from "@/cli/utils/index.js";
import { readProjectSettings } from "@/core/project/index.js";
import {
  FILE_BUCKETS_DIR,
  listFileBuckets,
  writeFileBuckets,
} from "@/core/resources/file-bucket/index.js";

async function pullAction({
  log,
  runTask,
  jsonMode,
}: CLIContext): Promise<RunCommandResult> {
  // Settings only: the local bucket files are about to be replaced, so one
  // that does not parse must not stop the pull that would fix it.
  const project = await readProjectSettings();
  const dir = join(dirname(project.configPath), FILE_BUCKETS_DIR);

  const remote = await runTask(
    "Fetching file buckets from Base44",
    () => listFileBuckets(),
    {
      successMessage: "File buckets fetched successfully",
      errorMessage: "Failed to fetch file buckets",
    },
  );

  const { written, deleted } = await runTask(
    "Syncing file bucket files",
    () => writeFileBuckets(dir, remote),
    {
      successMessage: "File bucket files synced successfully",
      errorMessage: "Failed to sync file bucket files",
    },
  );

  const outroMessage = `Pulled ${remote.length} file ${remote.length === 1 ? "bucket" : "buckets"} to ${dir}`;
  if (jsonMode) {
    return {
      outroMessage,
      stdout: `${JSON.stringify(
        { fileBucketsDir: dir, pulled: remote.length, written, deleted },
        null,
        2,
      )}\n`,
    };
  }

  if (written.length > 0) log.success(`Written: ${written.join(", ")}`);
  if (deleted.length > 0) log.warn(`Deleted: ${deleted.join(", ")}`);
  if (written.length === 0 && deleted.length === 0) {
    log.info("All file buckets are already up to date");
  }

  return { outroMessage };
}

export function getFileBucketsPullCommand(): Command {
  return new Base44Command("pull")
    .description(
      "Pull file buckets from Base44 to local files (replaces all local bucket files)",
    )
    .action(pullAction);
}
