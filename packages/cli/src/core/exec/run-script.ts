import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { dir, file } from "tmp-promise";
import { getExecWrapperPath } from "@/core/assets.js";
import { ApiError } from "@/core/errors.js";
import {
  DATA_ENV_ENV_VAR,
  EXEC_ENV_VARS,
  PRIVILEGED_ENV_VAR,
} from "@/core/exec/env-target.js";
import { createSecretMask } from "@/core/exec/mask-output.js";
import { getAppUserToken, getSiteUrl } from "@/core/project/api.js";
import { verifyDenoInstalled } from "@/core/utils/index.js";

interface RunScriptOptions {
  appId: string;
  code: string;
  /**
   * When set (a local `base44 dev` server, or an env-supplied target), the
   * SDK's `serverUrl` and access token are taken from here rather than fetched
   * via `getSiteUrl()` / `getAppUserToken()`.
   */
  local?: { serverUrl: string; token: string };
  privileged?: boolean;
  dataEnv?: string;
  /** Passed to `createClient` as `serviceToken`, enabling `base44.asServiceRole`. */
  serviceToken?: string;
  /** Exact SDK version the wrapper imports; the latest release when unset. */
  sdkVersion?: string;
}

const SDK_SPECIFIER = '"npm:@base44/sdk"';

function wrapperSource(sdkVersion: string | undefined): string {
  const source = readFileSync(getExecWrapperPath(), "utf-8");
  return sdkVersion
    ? source.replace(SDK_SPECIFIER, `"npm:@base44/sdk@${sdkVersion}"`)
    : source;
}

const DENO_CONFIG = {
  minimumDependencyAge: { exclude: ["npm:@base44/sdk"] },
};

// The wrapper reads and deletes this before the user script runs.
const SERVICE_TOKEN_ENV = "BASE44_SERVICE_TOKEN";

function inheritedEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const name of [
    ...EXEC_ENV_VARS,
    PRIVILEGED_ENV_VAR,
    DATA_ENV_ENV_VAR,
    SERVICE_TOKEN_ENV,
  ]) {
    delete env[name];
  }
  return env;
}

const appPreviewUrl = (appId: string) => `https://preview--${appId}.base44.app`;

async function resolveAppBaseUrl(appId: string) {
  try {
    return await getSiteUrl();
  } catch (error) {
    if (error instanceof ApiError && error.statusCode === 404) {
      return appPreviewUrl(appId);
    }
    throw error;
  }
}

function forwardMasked(
  source: Readable,
  destination: Writable,
  secrets: string[],
  onError: (error: Error) => void,
): Promise<void> {
  const masked = source.pipe(createSecretMask(secrets));
  masked.pipe(destination);
  // A closed reader (`| head`) or a full disk must not block the script on a
  // full pipe: drop the rest of its output instead.
  let stopped = false;
  const stop = (error: NodeJS.ErrnoException) => {
    if (stopped) {
      return;
    }
    stopped = true;
    masked.unpipe(destination);
    masked.resume();
    // Windows can report a closed reader as EOF.
    if (error.code !== "EPIPE" && error.code !== "EOF") {
      onError(error);
    }
  };
  destination.on("error", stop);
  return new Promise((resolve) => {
    masked.once("end", () => {
      const done = () => {
        destination.off("error", stop);
        resolve();
      };
      // Queued pipe writes can still fail after the last chunk, so the
      // listener stays until they are done.
      if (stopped) {
        done();
      } else {
        destination.write("", () => setImmediate(done));
      }
    });
  });
}

interface RunScriptResult {
  exitCode: number;
}

export async function runScript(
  options: RunScriptOptions,
): Promise<RunScriptResult> {
  const { appId, code, local, privileged, dataEnv, serviceToken, sdkVersion } =
    options;

  verifyDenoInstalled("to run scripts with exec");

  const cleanupFns: (() => void)[] = [];

  const tempScript = await file({ postfix: ".ts" });
  cleanupFns.push(tempScript.cleanup);
  writeFileSync(tempScript.path, code, "utf-8");
  const scriptPath = `file://${tempScript.path}`;

  // Local mode uses the caller-provided token + local server URL; remote mode
  // fetches the app-user token and the published site URL, or the preview URL
  // for an unpublished app (its API already serves its editors there).
  const [appUserToken, appBaseUrl] = local
    ? [local.token, local.serverUrl]
    : await Promise.all([getAppUserToken(), resolveAppBaseUrl(appId)]);

  // Copy the exec wrapper to a temp location outside node_modules.
  // This works with both Deno 1.x and 2.x, but is required for Deno 2.x
  // which treats files inside node_modules as Node modules and blocks
  // npm: specifiers in them.
  const tempWrapper = await file({ postfix: ".ts" });
  cleanupFns.push(tempWrapper.cleanup);
  writeFileSync(tempWrapper.path, wrapperSource(sdkVersion), "utf-8");

  // Deno's default minimum dependency age (24h) would hide a just-released SDK
  // (or refuse a pinned one); it keeps applying to everything else. The config's
  // directory becomes Deno's project root, so it gets an empty one of its own.
  const configDir = await dir({ unsafeCleanup: true });
  cleanupFns.push(configDir.cleanup);
  const configPath = join(configDir.path, "deno.json");
  writeFileSync(configPath, JSON.stringify(DENO_CONFIG), "utf-8");

  let outputError: Error | undefined;
  try {
    const exitCode = await new Promise<number>((resolvePromise) => {
      const child = spawn(
        "deno",
        // `none` resolves npm: specifiers from Deno's global cache; `auto` would
        // install into the caller's project node_modules (the cwd is kept for
        // the script's relative paths), replacing e.g. its @base44/sdk.
        [
          "run",
          "--allow-all",
          "--node-modules-dir=none",
          "--config",
          configPath,
          tempWrapper.path,
        ],
        {
          env: {
            ...inheritedEnv(),
            ...(serviceToken ? { [SERVICE_TOKEN_ENV]: serviceToken } : {}),
            SCRIPT_PATH: scriptPath,
            BASE44_APP_ID: appId,
            BASE44_ACCESS_TOKEN: appUserToken,
            BASE44_APP_BASE_URL: appBaseUrl,
            ...(privileged ? { BASE44_PRIVILEGED: "true" } : {}),
            ...(dataEnv ? { BASE44_DATA_ENV: dataEnv } : {}),
          },
          stdio: ["inherit", "pipe", "pipe"],
        },
      );

      // A printed SDK error, socket URL or debug log carries these tokens, so
      // everything the script writes is masked. The script also inherits the
      // CLI's own credentials when they come from the environment.
      const secrets = [
        appUserToken,
        serviceToken,
        process.env.BASE44_ACCESS_TOKEN,
        process.env.BASE44_REFRESH_TOKEN,
        process.env.BASE44_API_KEY,
      ]
        .map((secret) => secret?.trim())
        .filter((secret): secret is string => Boolean(secret));
      const onOutputError = (error: Error) => {
        outputError ??= error;
      };
      // The CLI's own output must not land inside the script's.
      const flushed = Promise.all([
        forwardMasked(child.stdout, process.stdout, secrets, onOutputError),
        forwardMasked(child.stderr, process.stderr, secrets, onOutputError),
      ]);

      child.on("close", (code) => {
        void flushed.then(() => resolvePromise(code ?? 1));
      });
    });

    if (outputError) {
      throw outputError;
    }
    return { exitCode };
  } finally {
    for (const cleanup of cleanupFns) {
      cleanup();
    }
  }
}
