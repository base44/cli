import { randomUUID } from "node:crypto";
import { gzipSync } from "node:zlib";
import ky, { HTTPError, type KyResponse } from "ky";
import { z } from "zod";
import { getAppClient } from "@/core/clients/index.js";
import { getBase44ApiUrl, getTestOverrides } from "@/core/config.js";
import { ApiError, SchemaValidationError } from "@/core/errors.js";
import type { SessionArtifact } from "@/core/session-import/artifacts.js";

export const MAX_SESSION_BYTES = 250 * 1024 * 1024;
// Servers before 250 MB support read only plain files of up to 50 MB, so a session that size stays plain.
const MAX_PLAIN_BYTES = 50 * 1024 * 1024;

/** The session as uploaded: gzipped when it's too large to send plain. */
export function sessionUpload(session: Uint8Array): Uint8Array {
  return session.length > MAX_PLAIN_BYTES ? gzipSync(session) : session;
}

const SessionImportResponseSchema = z
  .object({
    branch_id: z.string(),
    branch_name: z.string(),
    source: z.enum(["claude_code", "codex"]),
    turn_count: z.number(),
    branch_url: z.string(),
    continued: z.boolean(),
    source_ref: z.string(),
    // Servers before re-import support leave it out.
    reimported: z.boolean().default(false),
    imported_artifacts: z.number().default(0),
    skipped_artifacts: z.number().default(0),
    session_id: z.string().optional(),
    session_url: z.string().optional(),
  })
  .transform((data) => ({
    branchId: data.branch_id,
    branchName: data.branch_name,
    source: data.source,
    turnCount: data.turn_count,
    branchUrl: data.branch_url,
    continued: data.continued,
    sourceRef: data.source_ref,
    reimported: data.reimported,
    importedArtifacts: data.imported_artifacts,
    skippedArtifacts: data.skipped_artifacts,
    sessionId: data.session_id,
    sessionUrl: data.session_url,
  }));

type SessionImport = z.infer<typeof SessionImportResponseSchema>;

const ErrorEnvelopeSchema = z.object({
  error: z.object({
    code: z.string().optional(),
    message: z.string().optional(),
    details: z
      .object({ branch_name: z.string(), branch_url: z.string() })
      .partial()
      .optional(),
  }),
});

type ErrorDetails = z.infer<typeof ErrorEnvelopeSchema>["error"]["details"];

const NETWORK_BLOCKED =
  "Your Claude cloud environment can't reach Base44 yet. In the environment's settings, open Network access, add `app.base44.com` to Allowed domains, and try again.";

function messageFor(
  status: number,
  code: string | undefined,
  details: ErrorDetails,
  viaToken: boolean,
  serverMessage: string | undefined,
): string | undefined {
  if (code === "authority_unavailable" && serverMessage) return serverMessage;
  if (code === "branch_exists" && details?.branch_url) {
    return `Base Code already has ${details.branch_name ?? "a branch for this session"}. Open it: ${new URL(details.branch_url, getBase44ApiUrl())}`;
  }
  if (code === "session_changed" && details?.branch_url) {
    return `This session changed since it was imported into ${details.branch_name ?? "its branch"}, so its newer messages can't be added there. In Base Code, open Import session and choose Import into a new branch: ${new URL(details.branch_url, getBase44ApiUrl())}`;
  }
  if (code === "session_has_import") {
    return "This Base Code session already has an imported session. Import this one into a new session instead.";
  }
  if (code === "branch_busy") {
    return `${details?.branch_name ?? "The session's branch"} is still working in Base Code. Wait for it to finish, then import again.`;
  }
  if (code === "idempotency_key_in_use") {
    return "An import of this session is still running. Wait a moment and try again.";
  }
  if (code === "branch_not_on_github") {
    return `Branch '${details?.branch_name}' isn't on GitHub. Push it, or leave it out, and run the import again.`;
  }
  if (code === "repository_not_connected") {
    return "Connect this app to its GitHub repository in Base Code first.";
  }
  if (status === 401 && viaToken) {
    return "This import key expired or was already used. In Base Code, open Import session and copy a new prompt.";
  }
  if (status === 403) {
    return "You don't have edit access to this app, or this key was made for a different app.";
  }
  if (status === 404) return "Session import isn't available for this app.";
  if (status === 413)
    return "This session is over 250 MB and can't be imported.";
  if (code === "unsupported_file") {
    return "That file isn't a Claude Code or Codex session.";
  }
  if (code === "repository_mismatch") {
    return "This session is from a different repository than the app.";
  }
  if (status === 429) return "Too many imports. Wait a minute and try again.";
  return undefined;
}

/**
 * A fresh error that carries no request or response body: the body is the
 * user's conversation, and error reporting sends ApiError fields to PostHog.
 */
async function toImportError(
  error: unknown,
  viaToken: boolean,
): Promise<ApiError> {
  if (!(error instanceof HTTPError)) {
    // No HTTP response: the claude.ai sandbox refuses the connection.
    const reason = error instanceof Error ? error.message : String(error);
    return new ApiError(
      process.env.CLAUDE_CODE_REMOTE
        ? NETWORK_BLOCKED
        : `Couldn't reach Base44: ${reason}`,
      { hints: [] },
    );
  }
  const { status } = error.response;
  const fallback = await ApiError.fromHttpError(error, "importing session");
  const envelope = ErrorEnvelopeSchema.safeParse(fallback.responseBody);
  const { code, details, message } = envelope.success
    ? envelope.data.error
    : {};
  // The claude.ai egress proxy answers a blocked host with its own non-JSON 403.
  const blocked =
    process.env.CLAUDE_CODE_REMOTE &&
    status === 403 &&
    typeof fallback.responseBody !== "object";
  const known = blocked
    ? NETWORK_BLOCKED
    : messageFor(status, code, details, viaToken, message);
  return new ApiError(known ?? fallback.message, {
    statusCode: status,
    requestUrl: error.request.url,
    requestMethod: error.request.method,
    requestId: fallback.requestId,
    // The CLI's default 401 hint says `base44 login`, which a key user doesn't need.
    hints: known ? [] : fallback.hints,
  });
}

const MAX_RETRIES = 3;
// An import key lives 10 minutes from when the dialog minted it.
const MAX_TOTAL_WAIT_SECONDS = 600;

/** Seconds to wait before retrying, or undefined when a retry won't help. */
async function retryDelay(error: unknown): Promise<number | undefined> {
  if (!(error instanceof HTTPError)) return undefined;
  const { status, headers } = error.response;
  if (status !== 503 && status !== 429) return undefined;
  const body = await error.response
    .clone()
    .json()
    .catch(() => undefined);
  const code = ErrorEnvelopeSchema.safeParse(body).data?.error.code;
  if (
    !(status === 503 && code === "authority_unavailable") &&
    !(status === 429 && code === "rate_limited")
  ) {
    return undefined;
  }
  const seconds = Number(headers.get("Retry-After") ?? Number.NaN);
  return Number.isFinite(seconds) && seconds >= 0 ? seconds : 60;
}

/**
 * Uploads a session file. With an import key it goes through its own client:
 * base44Client would replace the Authorization header with the stored login and,
 * on a 401, refresh and retry as that user.
 */
export async function uploadSession(
  appId: string,
  content: Uint8Array,
  {
    token,
    sourceBranch,
    branches = [],
    artifacts = [],
    onRetry,
  }: {
    token?: string;
    sourceBranch?: string;
    branches?: string[];
    artifacts?: SessionArtifact[];
    onRetry?: (info: {
      status: number;
      seconds: number;
      attempt: number;
      attempts: number;
    }) => void;
  } = {},
): Promise<SessionImport> {
  const form = new FormData();
  form.append(
    "file",
    new Blob([content]),
    content[0] === 0x1f && content[1] === 0x8b
      ? "session.jsonl.gz"
      : "session.jsonl",
  );
  // The backend starts the new branch from this one when it's on GitHub.
  if (sourceBranch) form.append("source_branch", sourceBranch);
  for (const branch of branches) form.append("branches", branch);
  for (const { data, fileName } of artifacts) {
    form.append("artifacts", new Blob([data]), fileName);
  }
  if (artifacts.length) {
    form.append(
      "artifact_manifest",
      JSON.stringify(
        artifacts.map((a) => ({
          tool_use_id: a.toolUseId,
          file_name: a.fileName,
        })),
      ),
    );
  }
  // One key per run, shared by any retry of it: a retried upload gets the first
  // response back instead of creating a second branch.
  const idempotencyKey = randomUUID();

  // Retries resend the same form, key and Idempotency-Key: the server hands both
  // keys back when GitHub can't confirm access or the upload is rate limited.
  const post = () =>
    token
      ? ky.post(
          new URL(
            `/api/apps/${appId}/imported/session-imports`,
            getBase44ApiUrl(),
          ),
          {
            body: form,
            headers: {
              Authorization: `Bearer ${token}`,
              "User-Agent": "Base44 CLI",
              "Idempotency-Key": idempotencyKey,
            },
            timeout: 180_000,
          },
        )
      : getAppClient().post("imported/session-imports", {
          body: form,
          headers: { "Idempotency-Key": idempotencyKey },
          timeout: 180_000,
        });

  let response: KyResponse;
  let waited = 0;
  for (let attempt = 1; ; attempt++) {
    try {
      response = await post();
      break;
    } catch (error) {
      const seconds = await retryDelay(error);
      if (
        seconds === undefined ||
        attempt > MAX_RETRIES ||
        waited + seconds > MAX_TOTAL_WAIT_SECONDS
      ) {
        throw await toImportError(error, Boolean(token));
      }
      waited += seconds;
      onRetry?.({
        status: (error as HTTPError).response.status,
        seconds,
        attempt: attempt + 1,
        attempts: MAX_RETRIES + 1,
      });
      // ponytail: tests skip the wait rather than fake a clock in a child process.
      if (!getTestOverrides()?.skipRetryWait) {
        await new Promise((resolve) => setTimeout(resolve, seconds * 1000));
      }
    }
  }

  const result = SessionImportResponseSchema.safeParse(await response.json());
  if (!result.success) {
    throw new SchemaValidationError(
      "Invalid session import response from server",
      result.error,
    );
  }
  return result.data;
}
