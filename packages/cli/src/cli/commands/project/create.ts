import { basename, resolve } from "node:path";
import type { Option } from "@clack/prompts";
import { group, select, text } from "@clack/prompts";
import { Argument, type Command, Option as CommanderOption } from "commander";
import kebabCase from "lodash/kebabCase";
import type { CLIContext, RunCommandResult } from "@/cli/types.js";
import {
  type AppIdOptions,
  Base44Command,
  onPromptCancel,
  theme,
} from "@/cli/utils/index.js";
import { BASE44_APP_ID_ENV_VAR } from "@/core/consts.js";
import { InvalidInputError } from "@/core/errors.js";
import { isDirEmpty } from "@/core/index.js";
import type { Template } from "@/core/project/index.js";
import {
  createProjectFiles,
  listTemplates,
  setAppContext,
} from "@/core/project/index.js";
import {
  completeProjectSetup,
  DEFAULT_TEMPLATE_ID,
  getTemplateById,
  printProjectSummary,
} from "./scaffold-shared.js";
import { resolveWorkspaceId } from "./workspace-select.js";

interface CreateOptions {
  name?: string;
  path?: string;
  template?: string;
  deploy?: boolean;
  skills?: boolean;
  workspace?: string;
  org?: string;
}

function validateCreateOptions(command: Command): void {
  // `create` mints a new app, so it cannot use an existing app context.
  const { appId } = command.optsWithGlobals<AppIdOptions>();
  if (appId !== undefined) {
    command.error(
      `base44 create cannot be used with --app-id or ${BASE44_APP_ID_ENV_VAR}.`,
    );
  }

  const { path } = command.opts<CreateOptions>();

  if (path && !command.args.length) {
    command.error(
      "--path requires a project name argument. Usage: base44 create <name> --path <path>",
    );
  }
}

async function createInteractive(
  options: CreateOptions,
  ctx: CLIContext,
): Promise<RunCommandResult> {
  const templates = await listTemplates();
  const templateOptions: Option<Template>[] = templates.map((t) => ({
    value: t,
    label: t.name,
    hint: t.description,
  }));

  const result = await group(
    {
      template: () =>
        select({
          message: "Pick an option",
          options: templateOptions,
        }),
      name: () => {
        return options.name
          ? Promise.resolve(options.name)
          : text({
              message: "What is the name of your project?",
              placeholder: basename(process.cwd()),
              initialValue: basename(process.cwd()),
              validate: (value) => {
                if (!value || value.trim().length === 0) {
                  return "Every project deserves a name";
                }
              },
            });
      },
      projectPath: async ({ results }) => {
        const suggestedPath = (await isDirEmpty())
          ? "./"
          : `./${kebabCase(results.name)}`;
        return text({
          message: "Where should we create your project?",
          placeholder: suggestedPath,
          initialValue: suggestedPath,
        });
      },
    },
    {
      onCancel: onPromptCancel,
    },
  );

  return await executeCreate(
    {
      template: result.template,
      name: result.name,
      projectPath: result.projectPath as string,
      deploy: options.deploy,
      skills: options.skills,
      workspaceId: options.workspace ?? options.org,
      isInteractive: true,
    },
    ctx,
  );
}

async function createNonInteractive(
  options: CreateOptions,
  ctx: CLIContext,
): Promise<RunCommandResult> {
  ctx.log.info(`Creating a new project at ${resolve(options.path!)}`);

  const template = await getTemplateById(
    options.template ?? DEFAULT_TEMPLATE_ID,
  );

  return await executeCreate(
    {
      template,
      name: options.name!,
      projectPath: options.path!,
      deploy: options.deploy,
      skills: options.skills,
      workspaceId: options.workspace ?? options.org,
      isInteractive: false,
    },
    ctx,
  );
}

async function executeCreate(
  {
    template,
    name: rawName,
    description,
    projectPath,
    deploy,
    skills,
    workspaceId: flagWorkspaceId,
    isInteractive,
  }: {
    template: Template;
    name: string;
    description?: string;
    projectPath: string;
    deploy?: boolean;
    skills?: boolean;
    workspaceId?: string;
    isInteractive: boolean;
  },
  ctx: CLIContext,
): Promise<RunCommandResult> {
  const { log, runTask } = ctx;
  const name = rawName.trim();
  const resolvedPath = resolve(projectPath);

  const organizationId = await resolveWorkspaceId(
    ctx,
    flagWorkspaceId,
    isInteractive,
  );

  const { projectId } = await runTask(
    "Setting up your project...",
    async () => {
      return await createProjectFiles({
        name,
        description: description?.trim(),
        path: resolvedPath,
        template,
        organizationId,
      });
    },
    {
      successMessage: theme.colors.base44Orange("Project created successfully"),
      errorMessage: "Failed to create project",
    },
  );

  setAppContext({ id: projectId, projectRoot: resolvedPath });

  const summary = await completeProjectSetup(
    {
      projectId,
      name,
      resolvedPath,
      deploy,
      skills,
      isInteractive,
      initGitRepository: true,
    },
    ctx,
  );
  printProjectSummary(summary, log);

  return { outroMessage: "Your project is set up and ready to use" };
}

async function createAction(
  ctx: CLIContext,
  name: string | undefined,
  options: CreateOptions,
): Promise<RunCommandResult> {
  if (name && !options.path) {
    options.path = `./${kebabCase(name)}`;
  }

  const skipPrompts = !!(options.name ?? name) && !!options.path;

  if (!skipPrompts && ctx.isNonInteractive) {
    throw new InvalidInputError(
      "Project name and --path are required in non-interactive mode",
      {
        hints: [
          {
            message: "Usage: base44 create <name> --path <path>",
          },
        ],
      },
    );
  }

  if (skipPrompts) {
    return await createNonInteractive(
      { name: options.name ?? name, ...options },
      ctx,
    );
  }
  return await createInteractive({ name, ...options }, ctx);
}

export function getCreateCommand(): Command {
  return (
    new Base44Command("create", {
      requireAppContext: false,
      fullBanner: true,
    })
      .description("Create a new Base44 project")
      .addArgument(new Argument("name", "Project name").argOptional())
      .option("-p, --path <path>", "Path where to create the project")
      .option(
        "-t, --template <id>",
        "Template ID: tanstack-start (default, full-stack) or backend-only",
      )
      .option("--deploy", "Build and deploy the site")
      .option("--no-skills", "Skip AI agent skills installation")
      .option(
        "-w, --workspace <id>",
        "Workspace (organization) ID to create the app in (defaults to your personal workspace)",
      )
      // Hidden alias for --workspace.
      .addOption(
        new CommanderOption("--org <id>", "Alias for --workspace").hideHelp(),
      )
      .addHelpText(
        "after",
        `
Examples:
  $ base44 create my-app                                         Creates a full-stack TanStack Start project at ./my-app
  $ base44 create my-api --template backend-only                 Creates a backend-only project at ./my-api
  $ base44 create my-app --path ./projects/my-app --deploy       Creates a base44 project at ./project/my-app and deploys it
  $ base44 create my-app --workspace 507f1f77bcf86cd799439011     Creates a base44 project in the given workspace`,
      )
      .hook("preAction", validateCreateOptions)
      .action(createAction)
  );
}
