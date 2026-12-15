import { z } from "zod";

/**
 * A workspace (a.k.a. organization) the current user belongs to.
 *
 * The server returns snake_case; we transform to camelCase. Only the fields the
 * CLI needs are kept — the workspaces endpoint returns a much larger payload.
 */
export const WorkspaceSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    user_role: z.string().nullish(),
    subscription_tier: z.string().nullish(),
    is_enterprise: z.boolean().nullish(),
  })
  .transform((data) => ({
    id: data.id,
    name: data.name,
    userRole: data.user_role ?? undefined,
    subscriptionTier: data.subscription_tier ?? undefined,
    isEnterprise: data.is_enterprise ?? undefined,
  }));

export type Workspace = z.infer<typeof WorkspaceSchema>;

export const WorkspaceListResponseSchema = z.object({
  workspaces: z.array(WorkspaceSchema),
});

/** Response from POST /api/apps/{id}/metadata/move-to-workspace. */
export const MoveAppResponseSchema = z
  .looseObject({
    success: z.boolean().nullish(),
    message: z.string().nullish(),
    app_id: z.string().nullish(),
    new_workspace_id: z.string().nullish(),
  })
  .transform((data) => ({
    success: data.success ?? true,
    message: data.message ?? undefined,
    appId: data.app_id ?? undefined,
    newWorkspaceId: data.new_workspace_id ?? undefined,
  }));

export type MoveAppResult = z.infer<typeof MoveAppResponseSchema>;
