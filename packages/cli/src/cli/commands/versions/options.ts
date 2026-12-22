import { InvalidArgumentError, Option } from "commander";
import { parseGitHash } from "@/cli/utils/index.js";
import {
  DEFAULT_VERSION_UPLOAD_CONCURRENCY,
  MAX_VERSION_UPLOAD_CONCURRENCY,
} from "@/core/version/index.js";

/**
 * The options the versions lane's commands share, built here so two `--help`
 * screens cannot describe the same flag differently.
 */

export function outputDirOption(): Option {
  return new Option(
    "--output-dir <dir>",
    "Build output directory (defaults to the project's, else dist)",
  );
}

export function targetOption(): Option {
  return new Option("--target <name>", "Environment to serve the version at");
}

export function gitHashOption(): Option {
  return new Option(
    "--git-hash <hash>",
    "Commit the build came from (defaults to the checkout's HEAD)",
  ).argParser(parseGitHash);
}

export function routesFileOption(): Option {
  return new Option(
    "--routes-file <path>",
    "The app's routes as JSON, instead of reading them from its route files",
  );
}

export function runtimeSecretsOption(): Option {
  return new Option(
    "--runtime-secrets",
    "Compile backend functions to fetch their secrets at runtime instead of receiving them as bindings (required on plans with secure secrets)",
  );
}

export function concurrencyOption(): Option {
  return new Option("--concurrency <n>", "Parallel file uploads")
    .default(DEFAULT_VERSION_UPLOAD_CONCURRENCY)
    .argParser((value) => {
      const parsed = Number(value);
      if (
        !Number.isInteger(parsed) ||
        parsed < 1 ||
        parsed > MAX_VERSION_UPLOAD_CONCURRENCY
      ) {
        throw new InvalidArgumentError(
          `Expected a whole number between 1 and ${MAX_VERSION_UPLOAD_CONCURRENCY}.`,
        );
      }
      return parsed;
    });
}
