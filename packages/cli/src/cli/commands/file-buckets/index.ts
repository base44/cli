import { Command } from "commander";
import { getFileBucketsPullCommand } from "./pull.js";
import { getFileBucketsPushCommand } from "./push.js";

/** Registered only while `BASE44_FILE_BUCKETS` is on (see `program.ts`). */
export function getFileBucketsCommand(): Command {
  return new Command("file-buckets")
    .description("Manage project file buckets (base44/file-buckets/)")
    .addCommand(getFileBucketsPushCommand())
    .addCommand(getFileBucketsPullCommand());
}
