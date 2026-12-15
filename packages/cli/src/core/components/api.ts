import { randomUUID } from "node:crypto";
import { HTTPError, type KyResponse } from "ky";
import { base44Client } from "@/core/clients/index.js";
import {
  ComponentErrorEnvelopeSchema,
  type UploadedComponent,
  UploadedComponentSchema,
} from "@/core/components/schema.js";
import { ApiError, SchemaValidationError } from "@/core/errors.js";

export const MAX_COMPONENT_HTML_LENGTH = 512 * 1024;

interface UploadComponentInput {
  name: string;
  html: string;
  description?: string;
  workspaceId?: string;
}

const KNOWN_ERRORS: Record<string, string> = {
  not_found: "Uploading components isn't enabled for this account yet.",
  component_forbidden: "You can't add components to this workspace.",
  component_name_exists:
    "A component with this name is already in My Components. Pick another --name.",
  component_limit_reached:
    "My Components is full for this workspace. Delete a component and try again.",
  no_active_workspace:
    "Couldn't find that workspace. Run 'base44 workspace list'.",
};

async function toUploadError(error: unknown): Promise<ApiError> {
  if (!(error instanceof HTTPError)) {
    const reason = error instanceof Error ? error.message : String(error);
    return new ApiError(`Couldn't reach Base44: ${reason}`);
  }
  const fallback = await ApiError.fromHttpError(error, "uploading component");
  const envelope = ComponentErrorEnvelopeSchema.safeParse(
    fallback.responseBody,
  );
  const code = envelope.success ? envelope.data.error.code : undefined;
  const known = code ? KNOWN_ERRORS[code] : undefined;
  const message = envelope.success ? envelope.data.error.message : undefined;
  return new ApiError(known ?? message ?? fallback.message, {
    statusCode: error.response.status,
    requestUrl: error.request.url,
    requestMethod: error.request.method,
    requestId: fallback.requestId,
    hints: known ? [] : fallback.hints,
  });
}

export async function uploadComponent({
  name,
  html,
  description,
  workspaceId,
}: UploadComponentInput): Promise<UploadedComponent> {
  let response: KyResponse;
  try {
    response = await base44Client.post("api/workspace/my-components/upload", {
      json: { name, html, description: description ?? "" },
      headers: {
        "Idempotency-Key": randomUUID(),
        ...(workspaceId ? { "X-Active-Workspace-Id": workspaceId } : {}),
      },
      timeout: 120_000,
    });
  } catch (error) {
    throw await toUploadError(error);
  }

  const result = UploadedComponentSchema.safeParse(await response.json());
  if (!result.success) {
    throw new SchemaValidationError(
      "Invalid response from server",
      result.error,
    );
  }
  return result.data;
}
