/**
 * CLI Error System
 *
 * Error hierarchy:
 * - CLIError (base class)
 *   - UserError (user did something wrong - fixable by user)
 *   - SystemError (something broke - needs investigation)
 *
 * All errors support hints for actionable next steps.
 */

import { HTTPError } from "ky";
import { z } from "zod";
import {
  type ApiErrorResponse,
  ApiErrorResponseSchema,
} from "@/core/clients/schemas.js";

// Inlined rather than imported from core/auth/config to avoid a circular
// import (auth/config depends on this module for its error classes).
function usingWorkspaceApiKey(): boolean {
  return process.env.BASE44_API_KEY?.trim().startsWith("b44k_") ?? false;
}

// ============================================================================
// API Error Response Parsing
// ============================================================================

/**
 * Extracts a human-readable error message from an API error response body.
 * Uses Zod schema to safely parse the response and extract message/detail.
 *
 * @param errorBody - The raw error response body (unknown type)
 * @returns A formatted error message string
 */
export function formatApiError(
  errorBody: unknown,
  parsed?: ApiErrorResponse,
): string {
  const data = parsed ?? ApiErrorResponseSchema.safeParse(errorBody).data;

  if (data) {
    const content = data.message ?? data.detail;
    if (typeof content === "string") return content;
    if (content !== undefined) return JSON.stringify(content, null, 2);
  }

  if (typeof errorBody === "string") return errorBody;

  return JSON.stringify(errorBody, null, 2);
}

// ============================================================================
// API Validation Errors (structured per-item errors from extra_data.errors)
// ============================================================================

/**
 * Extracts display-ready detail lines from a parsed API error response.
 * Returns undefined if no extra_data.errors are present.
 */
function parseErrorDetails(
  extraData: ApiErrorResponse["extra_data"],
): string[] | undefined {
  const errors = extraData?.errors;
  if (!errors || errors.length === 0) return undefined;

  return errors.map((e) => `${e.name}: ${e.message}`);
}

// ============================================================================
// Types
// ============================================================================

export interface ErrorHint {
  message: string;
  command?: string; // Optional command to run
}

interface CLIErrorOptions {
  hints?: ErrorHint[];
  details?: string[];
  cause?: Error;
}

// ============================================================================
// Base Classes
// ============================================================================

/**
 * Base class for all CLI errors.
 * Provides structured error data with code, hints, details, and cause tracking.
 *
 * - `details`: Extra lines displayed below the error message (e.g. per-item validation failures).
 *   Subclasses populate this in their constructor.
 * - `hints`: Actionable suggestions displayed after details.
 */
abstract class CLIError extends Error {
  abstract readonly code: string;
  readonly hints: ErrorHint[];
  readonly details: string[];
  override readonly cause?: Error;

  constructor(message: string, options?: CLIErrorOptions) {
    super(message);
    this.name = this.constructor.name;
    this.hints = options?.hints ?? [];
    this.details = options?.details ?? [];
    this.cause = options?.cause;

    // Maintain proper stack trace in V8 environments (Node.js)
    Error.captureStackTrace(this, this.constructor);
  }
}

/**
 * User errors - the user did something wrong that they can fix.
 * Examples: not logged in, invalid config, missing project
 */
abstract class UserError extends CLIError {}

/**
 * System errors - something broke that needs investigation.
 * Examples: API failures, network issues, file system errors
 */
abstract class SystemError extends CLIError {}

// ============================================================================
// User Errors
// ============================================================================

/**
 * Thrown when the user is not authenticated.
 */
export class AuthRequiredError extends UserError {
  readonly code = "AUTH_REQUIRED";

  constructor(message = "Authentication required", options?: CLIErrorOptions) {
    super(message, {
      hints: options?.hints ?? [
        {
          message: "Run 'base44 login' to authenticate",
          command: "base44 login",
        },
      ],
      cause: options?.cause,
    });
  }
}

/**
 * Thrown when authentication has expired.
 */
export class AuthExpiredError extends UserError {
  readonly code = "AUTH_EXPIRED";

  constructor(
    message = "Authentication has expired",
    options?: CLIErrorOptions,
  ) {
    super(message, {
      hints: options?.hints ?? [
        {
          message: "Run 'base44 login' to re-authenticate",
          command: "base44 login",
        },
      ],
      cause: options?.cause,
    });
  }
}

/**
 * Thrown when a required config file is not found.
 */
export class ConfigNotFoundError extends UserError {
  readonly code = "CONFIG_NOT_FOUND";

  constructor(
    message = "No Base44 project found in this directory",
    options?: CLIErrorOptions,
  ) {
    super(message, {
      hints: options?.hints ?? [
        {
          message: "Run 'base44 create' to create a new project",
          command: "base44 create",
        },
        {
          message: "Or run 'base44 link' to link an existing project",
          command: "base44 link",
        },
      ],
      cause: options?.cause,
    });
  }
}

/**
 * Thrown when a config file has invalid syntax or structure.
 */
export class ConfigInvalidError extends UserError {
  readonly code = "CONFIG_INVALID";

  constructor(
    message: string,
    configFilePath?: string | null,
    options?: CLIErrorOptions,
  ) {
    const defaultHint = configFilePath
      ? `Check the file at ${configFilePath} for syntax errors`
      : "Check the file for syntax errors";
    super(message, {
      hints: options?.hints ?? [{ message: defaultHint }],
      cause: options?.cause,
    });
  }
}

/**
 * Thrown when trying to create a project that already exists.
 */
export class ConfigExistsError extends UserError {
  readonly code = "CONFIG_EXISTS";

  constructor(message: string, options?: CLIErrorOptions) {
    super(message, {
      hints: options?.hints ?? [
        {
          message: "Choose a different location or remove the existing project",
        },
      ],
      cause: options?.cause,
    });
  }
}

/**
 * Thrown when Zod/schema validation fails (data structure is wrong).
 *
 * @example
 * const result = schema.safeParse(data);
 * if (!result.success) {
 *   throw new SchemaValidationError("Invalid entity file", result.error, entityPath);
 * }
 */
export class SchemaValidationError extends UserError {
  readonly code = "SCHEMA_INVALID";
  readonly filePath?: string;

  constructor(context: string, zodError: z.ZodError, filePath?: string) {
    const message = filePath
      ? `${context} in ${filePath}:\n${z.prettifyError(zodError)}`
      : `${context}:\n${z.prettifyError(zodError)}`;

    const hints: ErrorHint[] = filePath
      ? [{ message: `Fix the schema/data structure errors in ${filePath}` }]
      : [{ message: "Fix the schema/data structure errors above" }];

    super(message, { hints });
    this.filePath = filePath;
  }
}

/**
 * Thrown when user input is invalid (e.g., template not found, project ID not found).
 */
export class InvalidInputError extends UserError {
  readonly code = "INVALID_INPUT";
}

/**
 * Thrown when a required external dependency is not installed (e.g., Deno, Git).
 */
export class DependencyNotFoundError extends UserError {
  readonly code = "DEPENDENCY_NOT_FOUND";

  constructor(message: string, options?: CLIErrorOptions) {
    super(message, {
      hints: options?.hints ?? [
        { message: "Install the required dependency and try again" },
      ],
      cause: options?.cause,
    });
  }
}

export class AppNotPublishedError extends UserError {
  readonly code = "APP_NOT_PUBLISHED";

  constructor(
    message = "This app has not been published yet, so it has no site URL",
    options?: CLIErrorOptions,
  ) {
    super(message, {
      hints: options?.hints ?? [
        {
          message:
            "Publish the app in the Base44 builder, or deploy its site with 'base44 deploy'",
          command: "base44 deploy",
        },
      ],
      cause: options?.cause,
    });
  }
}

/**
 * A static deploy of a commit that already has a different build. The server
 * keeps a commit's build unless the deploy asks to replace it, because two
 * builds of one commit can differ and one's entry point cannot be served from
 * the other's files.
 */
export class DeploymentExistsError extends UserError {
  readonly code = "DEPLOYMENT_EXISTS";

  constructor(gitHash: string, options?: CLIErrorOptions) {
    super(
      `Commit ${gitHash.slice(0, 12)} already has a different build, so this one was not deployed`,
      {
        hints: options?.hints ?? [
          {
            message:
              "Run the same command again with --overwrite to replace that build, or commit your changes and deploy the new commit",
          },
        ],
        cause: options?.cause,
      },
    );
  }
}

/**
 * The app does not have file buckets (the platform's `file_buckets_not_enabled`).
 * A user error, not a crash: nothing the CLI sent was wrong, the app just
 * cannot take buckets yet.
 */
export class FileBucketsNotEnabledError extends UserError {
  readonly code = "FILE_BUCKETS_NOT_ENABLED";

  constructor(message?: string, options?: CLIErrorOptions) {
    super(
      message
        ? `File buckets are not enabled for this app: ${message}`
        : "File buckets are not enabled for this app",
      {
        hints: options?.hints ?? [
          {
            message:
              "Remove base44/file-buckets/ or unset BASE44_FILE_BUCKETS to deploy without buckets",
          },
        ],
        cause: options?.cause,
      },
    );
  }
}

// ============================================================================
// System Errors
// ============================================================================

/** Keeps an unparseable error body loggable without dumping a whole HTML page. */
const MAX_RESPONSE_TEXT_CHARS = 500;

/**
 * The response body as text, for a response whose body would not parse as JSON.
 * Reads a clone so the caller's own body stays unconsumed, and never throws —
 * this runs on a path that is already reporting a failure.
 */
async function readResponseText(
  response: Response,
): Promise<string | undefined> {
  try {
    const text = (await response.clone().text()).trim();
    if (!text) return undefined;
    return text.length > MAX_RESPONSE_TEXT_CHARS
      ? `${text.slice(0, MAX_RESPONSE_TEXT_CHARS)}…`
      : text;
  } catch {
    return undefined;
  }
}

interface ApiErrorOptions extends CLIErrorOptions {
  statusCode?: number;
  requestUrl?: string;
  requestMethod?: string;
  requestBody?: unknown;
  responseBody?: unknown;
  requestId?: string;
}

/**
 * Thrown when an API request fails.
 */
export class ApiError extends SystemError {
  readonly code = "API_ERROR";
  readonly statusCode?: number;
  readonly requestUrl?: string;
  readonly requestMethod?: string;
  readonly requestBody?: unknown;
  readonly responseBody?: unknown;
  readonly requestId?: string;

  constructor(message: string, options?: ApiErrorOptions) {
    const hints =
      options?.hints ?? ApiError.getDefaultHints(options?.statusCode);
    super(message, { hints, details: options?.details, cause: options?.cause });
    this.statusCode = options?.statusCode;
    this.requestUrl = options?.requestUrl;
    this.requestMethod = options?.requestMethod;
    this.requestBody = options?.requestBody;
    this.responseBody = options?.responseBody;
    this.requestId = options?.requestId;
  }

  /**
   * Creates an ApiError from a caught error (typically HTTPError from ky).
   * Extracts status code, request info, and response body for error reporting.
   *
   * Normalizes backend KeyError responses (Python dict lookup failures) to
   * 404 status, since they represent "resource not found" conditions.
   *
   * @param error - The caught error (HTTPError, Error, or unknown)
   * @param context - Description of what operation failed (e.g., "syncing agents")
   *
   * @example
   * try {
   *   const response = await appClient.get("endpoint");
   * } catch (error) {
   *   throw await ApiError.fromHttpError(error, "fetching data");
   * }
   */
  static async fromHttpError(
    error: unknown,
    context: string,
  ): Promise<ApiError> {
    if (error instanceof HTTPError) {
      let message: string;
      let responseBody: unknown;
      let hints: ErrorHint[] | undefined;
      let details: string[] | undefined;
      try {
        responseBody = await error.response.clone().json();
        const parsed = ApiErrorResponseSchema.safeParse(responseBody);
        const parsedData = parsed.success ? parsed.data : undefined;
        message = formatApiError(responseBody, parsedData);
        if (parsedData) {
          hints = ApiError.getReasonHints(parsedData);
          details = parseErrorDetails(parsedData.extra_data);
        }
      } catch {
        // A non-JSON body is the one case where the server's own words are
        // lost: ky's message names only the status and URL, so an opaque 403
        // or 502 reads identically whoever emitted it. Keep the bytes (and,
        // when there are none, the content type) — they identify the layer
        // that answered, which JSON from our API would have named outright.
        const body = await readResponseText(error.response);
        responseBody = body;
        message = body
          ? `${error.message} — ${body}`
          : `${error.message} — empty body, content-type ${
              error.response.headers.get("content-type") ?? "absent"
            }`;
      }

      const statusCode = ApiError.normalizeStatusCode(
        error.response.status,
        responseBody,
      );
      const requestBody = error.options.context?.__requestBody;
      const requestId = error.response.headers.get("X-Request-ID") ?? undefined;

      return new ApiError(`Error ${context}: ${message}`, {
        statusCode,
        requestUrl: error.request.url,
        requestMethod: error.request.method,
        requestBody,
        responseBody,
        requestId,
        hints,
        details,
        cause: error,
      });
    }

    if (error instanceof Error) {
      return new ApiError(`Error ${context}: ${error.message}`, {
        cause: error,
      });
    }

    return new ApiError(`Error ${context}: ${String(error)}`);
  }

  private static getDefaultHints(statusCode?: number): ErrorHint[] {
    if (statusCode === 400) {
      return [
        {
          message:
            "The server rejected the request. Check the error message above for details.",
        },
      ];
    }
    if (statusCode === 401) {
      if (usingWorkspaceApiKey()) {
        return [
          {
            message:
              "The workspace API key (BASE44_API_KEY) was rejected. Verify it is valid and authorized for this app.",
          },
        ];
      }
      return [{ message: "Try logging in again", command: "base44 login" }];
    }
    if (statusCode === 403) {
      return [{ message: "You don't have permission to perform this action" }];
    }
    if (statusCode === 404) {
      return [{ message: "The requested resource was not found" }];
    }
    if (statusCode === 422) {
      return [
        {
          message:
            "The request was rejected due to a validation error. Check the error message above for details.",
        },
      ];
    }
    if (statusCode === 428) {
      return [
        {
          message:
            "The server rejected the request due to a precondition failure. Check the error message above for details",
        },
      ];
    }
    // Remaining 4xx are client errors, not connectivity problems, so the network
    // hint would mislead. Reserve it for connection failures and 5xx server faults.
    if (statusCode && statusCode < 500) {
      return [];
    }
    return [{ message: "Check your network connection and try again" }];
  }

  /**
   * Returns targeted hints for known `extra_data.reason` values
   * from a parsed API error response.
   * Add new entries to the map when the backend introduces new reason codes.
   */
  private static getReasonHints(
    parsedResponse: ApiErrorResponse,
  ): ErrorHint[] | undefined {
    const REASON_HINTS: Record<string, ErrorHint[]> = {
      requires_backend_platform_app: [
        {
          message:
            "This feature requires an app created with the Base44 CLI. Remove `base44/.app.jsonc` and run 'base44 link' to connect your project to a CLI-created app.",
        },
        {
          message:
            "Read more at https://docs.base44.com/developers/backend/overview/introduction",
        },
      ],
    };

    const reason = parsedResponse.extra_data?.reason;
    if (typeof reason !== "string") return undefined;

    return REASON_HINTS[reason];
  }

  /**
   * Backend KeyError responses (Python dict lookup failures) are semantically
   * "not found" — normalize them to 404.
   */
  private static normalizeStatusCode(
    statusCode: number,
    responseBody: unknown,
  ): number {
    if (
      (responseBody as Record<string, unknown> | null)?.error_type ===
      "KeyError"
    ) {
      return 404;
    }
    return statusCode;
  }
}

/**
 * Thrown when a file is not found.
 */
export class FileNotFoundError extends SystemError {
  readonly code = "FILE_NOT_FOUND";

  constructor(message: string, options?: CLIErrorOptions) {
    super(message, {
      hints: options?.hints ?? [
        { message: "Check the file path and try again" },
      ],
      cause: options?.cause,
    });
  }
}

/**
 * Thrown when a file cannot be read.
 */
export class FileReadError extends SystemError {
  readonly code = "FILE_READ_ERROR";

  constructor(message: string, options?: CLIErrorOptions) {
    super(message, {
      hints: options?.hints ?? [
        { message: "Check file permissions and try again" },
      ],
      cause: options?.cause,
    });
  }
}

/**
 * Thrown for unexpected internal errors.
 */
export class InternalError extends SystemError {
  readonly code = "INTERNAL_ERROR";

  constructor(message: string, options?: CLIErrorOptions) {
    super(message, {
      hints: options?.hints ?? [
        {
          message:
            "This is an unexpected error. Please report it if it persists.",
        },
      ],
      cause: options?.cause,
    });
  }
}

export class ResourceDeploymentError extends SystemError {
  readonly code = "RESOURCE_DEPLOYMENT_FAILED";
}

/**
 * Thrown when type generation fails for an entity.
 */
export class TypeGenerationError extends SystemError {
  readonly code = "TYPE_GENERATION_ERROR";

  constructor(message: string, entityName?: string, cause?: unknown) {
    super(message, {
      hints: [
        {
          message: entityName
            ? `Check the schema for entity "${entityName}"`
            : "Check your entity schemas for errors",
        },
      ],
      cause: cause instanceof Error ? cause : undefined,
    });
  }
}

// ============================================================================
// Type Guards
// ============================================================================

/**
 * Check if an error is a CLIError (has code and hints).
 */
export function isCLIError(error: unknown): error is CLIError {
  return error instanceof CLIError;
}

/**
 * Check if an error is a UserError.
 */
export function isUserError(error: unknown): error is UserError {
  return error instanceof UserError;
}

/**
 * Check if an error is a SystemError.
 */
export function isSystemError(error: unknown): error is SystemError {
  return error instanceof SystemError;
}

/**
 * Which step of a multi-step command a failure came from.
 *
 * Here rather than beside any one command: the envelope that reads the tag is
 * the generic command framework, and a framework importing a feature module to
 * read its own output is the dependency backwards. The vocabulary stays with
 * the command that owns it.
 */
const STEP = Symbol.for("base44.commandStep");

/** Tag an error with its step without wrapping it, so the original type,
 * status and request id still reach the envelope. */
export async function tagStep<T>(
  step: string,
  run: () => Promise<T>,
): Promise<T> {
  try {
    // Awaited inside the try so a callback that throws SYNCHRONOUSLY is tagged
    // too — `run().catch(...)` would let that one escape untagged.
    return await run();
  } catch (error) {
    // The innermost tag wins: an outer step re-tagging would report where the
    // failure surfaced rather than where it happened. `isExtensible` too: a
    // library that freezes its errors would turn the tag into a TypeError and
    // lose the original entirely.
    if (
      error !== null &&
      typeof error === "object" &&
      !(STEP in error) &&
      Object.isExtensible(error)
    ) {
      Object.defineProperty(error, STEP, { value: step, enumerable: false });
    }
    throw error;
  }
}

/** The step a tagged error came from, or `undefined` for an untagged one. */
export function stepOf(error: unknown): string | undefined {
  return error !== null && typeof error === "object" && STEP in error
    ? (error as Record<symbol, string>)[STEP]
    : undefined;
}
