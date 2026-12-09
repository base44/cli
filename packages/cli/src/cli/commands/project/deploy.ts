import type { Logger } from "@base44-cli/logger";
import { confirm, isCancel } from "@clack/prompts";
import type { Command } from "commander";
import { Option } from "commander";
import {
  filterPendingOAuth,
  promptOAuthFlows,
} from "@/cli/commands/connectors/oauth-prompt.js";
import { formatDeployResult } from "@/cli/commands/functions/formatDeployResult.js";
import { maybeBuildBeforeDeploy } from "@/cli/commands/project/site-build.js";
import type { CLIContext, RunCommandResult } from "@/cli/types.js";
import {
  Base44Command,
  getConnectorsUrl,
  getDashboardUrl,
  parseGitHash,
  theme,
} from "@/cli/utils/index.js";
import { InvalidInputError, ResourceDeploymentError } from "@/core/errors.js";
import {
  deployAll,
  hasResourcesToDeploy,
  readProjectConfig,
} from "@/core/project/index.js";
import type {
  ConnectorSyncResult,
  StripeSyncResult,
} from "@/core/resources/connector/index.js";
import { fileBucketsEnabled } from "@/core/version/gate.js";

interface DeployOptions {
  yes?: boolean;
  build?: boolean;
  projectRoot?: string;
  gitHash?: string;
  overwrite?: boolean;
}

export async function deployAction(
  ctx: CLIContext,
  options: DeployOptions = {},
): Promise<RunCommandResult> {
  const { isNonInteractive, log } = ctx;
  if (isNonInteractive && !options.yes) {
    throw new InvalidInputError("--yes is required in non-interactive mode");
  }

  const projectData = await readProjectConfig(options.projectRoot);

  // Read (and so checked for shape) either way. With the gate off they are
  // not pushed, and saying nothing would read as deployed.
  const pushesFileBuckets = fileBucketsEnabled();
  const bucketCount = projectData.fileBuckets.length;
  if (bucketCount > 0 && !pushesFileBuckets) {
    log.warn(
      `Skipping ${bucketCount} file ${bucketCount === 1 ? "bucket" : "buckets"}: \`base44 deploy\` cannot push file buckets yet`,
    );
  }

  if (!(await hasResourcesToDeploy(projectData))) {
    return {
      outroMessage: "No resources found to deploy",
    };
  }

  const {
    project,
    entities,
    functions,
    actors,
    agents,
    connectors,
    authConfig,
  } = projectData;

  // Build summary of what will be deployed
  const summaryLines: string[] = [];
  if (entities.length > 0) {
    summaryLines.push(
      `  - ${entities.length} ${entities.length === 1 ? "entity" : "entities"}`,
    );
  }
  if (functions.length > 0) {
    summaryLines.push(
      `  - ${functions.length} ${functions.length === 1 ? "function" : "functions"}`,
    );
  }
  if (actors.length > 0) {
    summaryLines.push(
      `  - ${actors.length} ${actors.length === 1 ? "actor" : "actors"}`,
    );
  }
  if (agents.length > 0) {
    summaryLines.push(
      `  - ${agents.length} ${agents.length === 1 ? "agent" : "agents"}`,
    );
  }
  if (connectors.length > 0) {
    summaryLines.push(
      `  - ${connectors.length} ${connectors.length === 1 ? "connector" : "connectors"}`,
    );
  }
  if (authConfig.length > 0) {
    summaryLines.push("  - Auth config");
  }
  if (pushesFileBuckets && bucketCount > 0) {
    summaryLines.push(
      `  - ${bucketCount} file ${bucketCount === 1 ? "bucket" : "buckets"}`,
    );
  }
  if (project.visibility) {
    summaryLines.push(`  - Visibility: ${project.visibility}`);
  }
  if (project.site?.outputDirectory) {
    summaryLines.push(`  - Site from ${project.site.outputDirectory}`);
  }

  // Confirmation prompt
  if (!options.yes) {
    log.warn(
      `This will update your Base44 app with:\n${summaryLines.join("\n")}`,
    );

    const shouldDeploy = await confirm({
      message: "Are you sure you want to continue?",
    });

    if (isCancel(shouldDeploy) || !shouldDeploy) {
      return { outroMessage: "Deployment cancelled" };
    }
  } else {
    log.info(`Deploying:\n${summaryLines.join("\n")}`);
  }

  await maybeBuildBeforeDeploy(ctx, project, options.build);

  // Deploy resources with per-function progress
  let functionCompleted = 0;
  const functionTotal = functions.length;
  let actorCompleted = 0;

  const result = await deployAll(projectData, {
    gitHash: options.gitHash,
    overwrite: options.overwrite,
    onSiteProgress: (message) => {
      log.message(theme.styles.dim(message));
    },
    onVisibilitySet: (level) => {
      log.success(`App visibility set to ${level}`);
    },
    onFunctionStart: (names) => {
      const label = names.length === 1 ? names[0] : `${names.length} functions`;
      log.step(
        theme.styles.dim(
          `[${functionCompleted + 1}/${functionTotal}] Deploying ${label}...`,
        ),
      );
    },
    onFunctionResult: (r) => {
      functionCompleted++;
      formatDeployResult(r, log);
    },
    onActorStart: (name) => {
      log.step(
        theme.styles.dim(
          `[${actorCompleted + 1}/${actors.length}] Deploying ${name}...`,
        ),
      );
    },
    onActorResult: (result) => {
      actorCompleted++;
      formatDeployResult(result, log);
    },
  });

  const buckets = result.fileBucketResult;
  if (buckets) {
    const synced = [
      ...buckets.created.map((name) => `${name} (created)`),
      ...buckets.updated.map((name) => `${name} (updated)`),
    ];
    if (synced.length > 0) {
      log.success(`File buckets saved: ${synced.join(", ")}`);
    }
    if (buckets.deleted.length > 0) {
      log.warn(
        `File buckets deleted: ${buckets.deleted.join(", ")} (their stored files stay, under the closed default)`,
      );
    }
    if (synced.length === 0 && buckets.deleted.length === 0) {
      log.info("File buckets are already up to date");
    }
  }

  // Handle connector-specific post-deploy flows
  const connectorResults = result.connectorResults ?? [];
  await handleOAuthConnectors(connectorResults, isNonInteractive, options, log);
  const stripeResult = connectorResults.find((r) => r.type === "stripe");
  if (stripeResult?.action === "provisioned") {
    printStripeResult(stripeResult as StripeSyncResult, log);
  }

  log.message(
    `${theme.styles.header("Dashboard")}: ${theme.colors.links(getDashboardUrl())}`,
  );
  if (result.appUrl) {
    log.message(
      `${theme.styles.header("App URL")}: ${theme.colors.links(result.appUrl)}`,
    );
  }

  // Like a failed function, a failed connector fails the deploy, but only
  // after everything else has shipped.
  const failedConnectors = connectorResults.flatMap((r) =>
    r.action === "error" ? [`Connector ${r.type}: ${r.error}`] : [],
  );
  if (failedConnectors.length > 0) {
    throw new ResourceDeploymentError("Some connectors failed to sync", {
      details: failedConnectors,
    });
  }

  return { outroMessage: "App deployed successfully" };
}

export function getDeployCommand(): Command {
  return new Base44Command("deploy")
    .description(
      "Deploy all project resources (entities, functions, actors, agents, connectors, and site)",
    )
    .option("-y, --yes", "Skip confirmation prompt")
    .option("--build", "Build the site before deploying (skips the prompt)")
    .option("--no-build", "Deploy without building (skips the prompt)")
    .addOption(
      new Option(
        "--git-hash <hash>",
        "Deploy by the commit the build came from, through the deployments API",
      ).argParser(parseGitHash),
    )
    .option(
      "--overwrite",
      "Replace the build the commit already has (with --git-hash)",
    )
    .action(deployAction);
}

async function handleOAuthConnectors(
  connectorResults: ConnectorSyncResult[],
  isNonInteractive: boolean,
  options: DeployOptions,
  log: Logger,
): Promise<void> {
  const needsOAuth = filterPendingOAuth(connectorResults);
  if (needsOAuth.length === 0) return;

  const oauthOutcomes = await promptOAuthFlows(needsOAuth, log, {
    skipPrompt: options.yes || isNonInteractive,
  });

  const allAuthorized =
    oauthOutcomes.size > 0 &&
    [...oauthOutcomes.values()].every((s) => s === "ACTIVE");
  if (!allAuthorized) {
    log.info(
      "Some connectors still require authorization. Run 'base44 connectors push' or open the links above in your browser.",
    );
  }
}

function printStripeResult(r: StripeSyncResult, log: Logger): void {
  log.success("Stripe sandbox provisioned");
  if (r.claimUrl) {
    log.info(`  Claim your Stripe sandbox: ${theme.colors.links(r.claimUrl)}`);
  }
  log.info(`  Connectors dashboard: ${theme.colors.links(getConnectorsUrl())}`);
}
