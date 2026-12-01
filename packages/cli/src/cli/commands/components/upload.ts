import { extname, resolve } from "node:path";
import type { Command } from "commander";
import type { CLIContext, RunCommandResult } from "@/cli/types.js";
import { Base44Command, theme, toJsonStdout } from "@/cli/utils/index.js";
import {
  MAX_COMPONENT_HTML_LENGTH,
  uploadComponent,
} from "@/core/components/index.js";
import { InvalidInputError } from "@/core/errors.js";
import { readTextFile } from "@/core/utils/fs.js";

interface UploadOptions {
  name: string;
  description?: string;
  workspace?: string;
}

const HTML_EXTENSIONS = new Set([".html", ".htm"]);

async function uploadComponentAction(
  { runTask, log, jsonMode }: CLIContext,
  file: string,
  options: UploadOptions,
): Promise<RunCommandResult> {
  const name = options.name.trim();
  if (!name) {
    throw new InvalidInputError("--name can't be empty.");
  }
  if (!HTML_EXTENSIONS.has(extname(file).toLowerCase())) {
    throw new InvalidInputError(
      "The component must be an .html file: one self-contained document with its CSS and JS inlined.",
    );
  }
  const html = await readTextFile(resolve(file));
  if (!html.trim()) {
    throw new InvalidInputError(`${file} is empty.`);
  }
  if (html.length > MAX_COMPONENT_HTML_LENGTH) {
    throw new InvalidInputError(
      `${file} is over 512 KB. Move large images out of the file and link them instead.`,
    );
  }

  const component = await runTask(
    "Uploading component...",
    () =>
      uploadComponent({
        name,
        html,
        description: options.description,
        workspaceId: options.workspace,
      }),
    { errorMessage: "Failed to upload component" },
  );

  const outroMessage = `Uploaded ${theme.styles.bold(component.name)} to My Components`;
  if (jsonMode) {
    return { outroMessage, stdout: toJsonStdout(component) };
  }

  log.message(
    `  ${theme.styles.dim(component.id)}\n  ${theme.colors.links(component.sourceFileUrl)}\n  ${theme.styles.dim("Add it to any app from the components picker in the Base44 editor.")}`,
  );
  return { outroMessage };
}

export function getComponentsUploadCommand(): Command {
  return new Base44Command("upload", { requireAppContext: false })
    .description(
      "Upload an HTML component to your workspace's My Components library",
    )
    .argument("<file>", "The component as one self-contained .html file")
    .requiredOption(
      "-n, --name <name>",
      "Component name, unique in the library",
    )
    .option(
      "-d, --description <text>",
      "What the component is and when to use it",
    )
    .option(
      "-w, --workspace <workspace-id>",
      "Workspace to upload to (defaults to your personal workspace)",
    )
    .action(uploadComponentAction);
}
