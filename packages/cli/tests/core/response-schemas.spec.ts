import { describe, expect, it } from "vitest";
import {
  OAuthErrorSchema,
  TokenResponseSchema,
} from "../../src/core/auth/schema.js";
import {
  AppDetailSchema,
  ProjectSchema,
} from "../../src/core/project/schema.js";
import { ListConnectorsResponseSchema } from "../../src/core/resources/connector/schema.js";
import { MoveAppResponseSchema } from "../../src/core/workspace/schema.js";

// The API serializes a missing optional value as `null`, not by omitting the
// key. Optional metadata fields in upstream response schemas must accept both
// and normalize `null` to `undefined` at the parse boundary.
describe("upstream response schemas accept null for optional metadata", () => {
  it("external-auth/list: connector with null user_email", () => {
    const result = ListConnectorsResponseSchema.parse({
      integrations: [
        {
          integration_type: "wix",
          status: "active",
          scopes: [],
          user_email: null,
        },
      ],
    });

    expect(result.integrations[0]).toEqual({
      integrationType: "wix",
      status: "active",
      scopes: [],
      userEmail: undefined,
    });
  });

  it("api/apps/{id}: app with null name", () => {
    const result = AppDetailSchema.parse({
      id: "app-1",
      name: null,
      organization_id: null,
    });

    expect(result.name).toBeUndefined();
  });

  it("projects list: app with null is_managed_source_code", () => {
    const result = ProjectSchema.parse({
      id: "app-1",
      name: "My App",
      user_description: null,
      is_managed_source_code: null,
    });

    expect(result.isManagedSourceCode).toBeUndefined();
  });

  it("move-to-workspace: response with null fields", () => {
    const result = MoveAppResponseSchema.parse({
      success: null,
      message: null,
      app_id: null,
      new_workspace_id: null,
    });

    expect(result).toEqual({
      success: true,
      message: undefined,
      appId: undefined,
      newWorkspaceId: undefined,
    });
  });

  it("oauth/token: token response with null scope", () => {
    const result = TokenResponseSchema.parse({
      access_token: "access",
      token_type: "Bearer",
      expires_in: 3600,
      refresh_token: "refresh",
      scope: null,
    });

    expect(result.scope).toBeUndefined();
  });

  it("oauth/token: error response with null error_description", () => {
    const result = OAuthErrorSchema.parse({
      error: "authorization_pending",
      error_description: null,
    });

    expect(result.error).toBe("authorization_pending");
  });
});
