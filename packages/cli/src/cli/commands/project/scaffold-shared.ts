import { confirm, isCancel } from "@clack/prompts";
import { execa } from "execa";
import type { CLIContext } from "@/cli/types.js";
import { getDashboardUrl, theme } from "@/cli/utils/index.js";
import { InvalidInputError } from "@/core/errors.js";
import { pushEntities } from "@/core/index.js";
import type { Template } from "@/core/project/index.js";
import {
  deployProjectSite,
  listTemplates,
  readProjectConfig,
} from "@/core/project/index.js";
import { detectFullStackArtifact } from "@/core/site/index.js";
import {
  initRepositoryWithCommit,
  isInsideGitWorkTree,
} from "@/core/utils/index.js";

export const DEFAULT_TEMPLATE_ID = "tanstack-start";

/**
 * Retired template ids and the template that replaced each, so scripts and
 * agent instructions written against the old id keep working.
 */
const TEMPLATE_ALIASES: Record<string, string> = {
  "backend-and-client": "tanstack-start",
};

export async function getTemplateById(templateId: string): Promise<Template> {
  const templates = await listTemplates();
  const id = TEMPLATE_ALIASES[templateId] ?? templateId;
  const template = templates.find((t) => t.id === id);
  if (!template) {
    const validIds = templates.map((t) => t.id).join(", ");
    throw new InvalidInputError(`Template "${templateId}" not found.`, {
      hints: [{ message: `Use one of: ${validIds}` }],
    });
  }
  return template;
}

interface CompleteProjectSetupOptions {
  projectId: string;
  name: string;
  resolvedPath: string;
  deploy?: boolean;
  skills?: boolean;
  isInteractive: boolean;
  /**
   * Make the project a git repository with its scaffold as the first commit.
   * Only for a project in a folder of its own (`create`): `scaffold` writes
   * into the current folder, whose other files are not ours to commit.
   */
  initGitRepository?: boolean;
}

interface ProjectSetupResult {
  name: string;
  dashboardUrl: string;
  appUrl?: string;
}

// Requires `setAppContext()` to have run first so `getAppClient()` /
// `getDashboardUrl()` resolve.
export async function completeProjectSetup(
  {
    projectId,
    name,
    resolvedPath,
    deploy,
    skills,
    isInteractive,
    initGitRepository = false,
  }: CompleteProjectSetupOptions,
  { runTask, log }: CLIContext,
): Promise<ProjectSetupResult> {
  const { project, entities } = await readProjectConfig(resolvedPath);
  let finalAppUrl: string | undefined;

  // A full-stack build deploys by the commit that produced it, so a new project
  // starts as a repository with one. A project created inside an existing
  // repository is left for its owner to commit.
  const initialCommit = initGitRepository
    ? await commitNewProject(resolvedPath, log)
    : undefined;

  if (entities.length > 0) {
    let shouldPushEntities: boolean;

    if (isInteractive) {
      const result = await confirm({
        message:
          "Set up the backend data now? (This pushes the data models used by the template to Base44)",
      });
      shouldPushEntities = !isCancel(result) && result;
    } else {
      shouldPushEntities = !!deploy;
    }

    if (shouldPushEntities) {
      await runTask(
        `Pushing ${entities.length} data models to Base44...`,
        async () => {
          await pushEntities(entities);
        },
        {
          successMessage: theme.colors.base44Orange(
            "Data models pushed successfully",
          ),
          errorMessage: "Failed to push data models",
        },
      );
    }
  }

  if (project.site) {
    const { installCommand, buildCommand } = project.site;

    let shouldDeploy: boolean;

    if (isInteractive) {
      const result = await confirm({
        message: "Would you like to deploy the site now? (Hosted on Base44)",
      });
      shouldDeploy = !isCancel(result) && result;
    } else {
      shouldDeploy = !!deploy;
    }

    if (shouldDeploy && installCommand && buildCommand) {
      const { appUrl, needsCommit } = await runTask(
        "Installing dependencies...",
        async (updateMessage) => {
          await execa({ cwd: resolvedPath, shell: true })`${installCommand}`;

          updateMessage("Building project...");
          await execa({
            cwd: resolvedPath,
            shell: true,
            env: { VITE_BASE44_APP_ID: projectId },
          })`${buildCommand}`;

          // A worker build ships by commit (and is then published); a static
          // build keeps the archive upload, which goes live as it always did.
          const isWorkerBuild = Boolean(
            await detectFullStackArtifact(resolvedPath),
          );
          if (isWorkerBuild && !initialCommit) {
            return { appUrl: undefined, needsCommit: true };
          }
          updateMessage("Deploying site...");
          const appUrl = await deployProjectSite(project, {
            gitHash: isWorkerBuild ? initialCommit : undefined,
          });
          return { appUrl, needsCommit: false };
        },
        {
          successMessage: theme.colors.base44Orange(
            "Site deployed successfully",
          ),
          errorMessage: "Failed to deploy site",
        },
      );

      if (needsCommit) {
        log.warn(
          "The site was built but not deployed: it deploys by the commit that produced it. Commit the project, then run: base44 deploy -y --git-hash $(git rev-parse HEAD)",
        );
      }
      finalAppUrl = appUrl;
    }
  }

  if (skills) {
    try {
      await runTask(
        "Installing AI agent skills...",
        async () => {
          await execa("npx", ["-y", "skills", "add", "base44/skills", "-y"], {
            cwd: resolvedPath,
            shell: true,
          });
        },
        {
          successMessage: theme.colors.base44Orange(
            "AI agent skills added successfully",
          ),
          errorMessage:
            "Failed to add AI agent skills - you can add them later with: npx skills add base44/skills",
        },
      );
    } catch {
      // Non-critical; runTask already showed the error, so continue.
    }
  }

  return {
    name,
    dashboardUrl: getDashboardUrl(projectId),
    appUrl: finalAppUrl,
  };
}

/**
 * Make a new project a git repository with its scaffold as the first commit,
 * and return that commit. Undefined when the project sits inside an existing
 * repository (its owner commits it) or git is unavailable — neither is an
 * error: only deploying a full-stack build needs the commit.
 */
async function commitNewProject(
  projectRoot: string,
  log: CLIContext["log"],
): Promise<string | undefined> {
  if (await isInsideGitWorkTree(projectRoot)) {
    return undefined;
  }
  try {
    return await initRepositoryWithCommit(
      projectRoot,
      "Initial commit from base44 create",
    );
  } catch {
    log.info(
      "Skipped creating a git repository (is git installed?). Full-stack builds deploy by commit, so commit the project before deploying.",
    );
    return undefined;
  }
}

export function printProjectSummary(
  { name, dashboardUrl, appUrl }: ProjectSetupResult,
  log: CLIContext["log"],
): void {
  log.message(
    `${theme.styles.header("Project")}: ${theme.colors.base44Orange(name)}`,
  );
  log.message(
    `${theme.styles.header("Dashboard")}: ${theme.colors.links(dashboardUrl)}`,
  );

  if (appUrl) {
    log.message(
      `${theme.styles.header("Site")}: ${theme.colors.links(appUrl)}`,
    );
  }
}
