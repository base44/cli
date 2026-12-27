import type { Server } from "node:http";
import { createServer } from "node:http";
import express from "express";
import getPort from "get-port";

// ─── RESPONSE TYPES ──────────────────────────────────────────
// (same as Base44APIMock for interface parity)

interface DeviceCodeResponse {
  device_code: string;
  user_code: string;
  verification_uri: string;
  expires_in: number;
  interval: number;
}

interface TokenResponse {
  access_token: string;
  refresh_token: string;
  expires_in: number;
  token_type: string;
}

interface UserInfoResponse {
  email: string;
  name?: string;
}

interface EntitiesPushResponse {
  created: string[];
  updated: string[];
  deleted: string[];
}

interface FunctionsPushResponse {
  deployed: string[];
  deleted: string[];
  errors: Array<{ name: string; message: string }> | null;
}

interface SiteDeployResponse {
  app_url: string;
}

interface SiteUrlResponse {
  url: string;
}

interface AgentsPushResponse {
  created: string[];
  updated: string[];
  deleted: string[];
}

interface AgentsFetchResponse {
  items: Array<{ name: string; [key: string]: unknown }>;
  total: number;
}

interface AgentSkillsFetchResponse {
  items: Array<{ name: string; description: string; body: string }>;
  total: number;
}

interface FunctionLogEntry {
  time: string;
  level: "info" | "warning" | "error" | "debug";
  message: string;
}

type FunctionLogsResponse = FunctionLogEntry[];

interface WorkflowListItem {
  id: string;
  name: string;
  status: string;
  description?: string | null;
  status_reason?: string | null;
  total_runs?: number;
  consecutive_failures?: number;
  last_run_at?: string | null;
  last_run_status?: string | null;
}

type WorkflowsListResponse = WorkflowListItem[];

interface WorkflowRunItem {
  run_id: string;
  workflow_id: string;
  workflow_name?: string;
  trigger_type?: string;
  status: string;
  started_at?: string | null;
  completed_at?: string | null;
  duration_ms?: number;
  steps_count?: number;
  error_message?: string | null;
  is_test_run?: boolean;
  status_reason?: string;
}

type WorkflowRunsResponse = WorkflowRunItem[];

type SecretsListResponse = Record<string, string>;

interface SecretsSetResponse {
  success: boolean;
}

interface SecretsDeleteResponse {
  success: boolean;
}

interface SingleFunctionDeployResponse {
  status: "deployed" | "unchanged";
  warnings?: string[];
}

interface AutomationBase {
  name: string;
  description?: string | null;
  function_args?: Record<string, unknown> | null;
  is_active?: boolean;
}

interface ScheduledOneTimeAutomation extends AutomationBase {
  type: "scheduled";
  schedule_mode: "one-time";
  one_time_date: string;
}

interface ScheduledCronAutomation extends AutomationBase {
  type: "scheduled";
  schedule_mode: "recurring";
  schedule_type: "cron";
  cron_expression: string;
  ends_type?: "never" | "on" | "after";
  ends_on_date?: string | null;
  ends_after_count?: number | null;
}

interface ScheduledSimpleAutomation extends AutomationBase {
  type: "scheduled";
  schedule_mode: "recurring";
  schedule_type: "simple";
  repeat_unit: "minutes" | "hours" | "days" | "weeks" | "months";
  repeat_interval?: number;
  start_time?: string | null;
  repeat_on_days?: number[] | null;
  repeat_on_day_of_month?: number | null;
  ends_type?: "never" | "on" | "after";
  ends_on_date?: string | null;
  ends_after_count?: number | null;
}

interface EntityAutomation extends AutomationBase {
  type: "entity";
  entity_name: string;
  event_types: Array<"create" | "update" | "delete">;
}

type AutomationData =
  | ScheduledOneTimeAutomation
  | ScheduledCronAutomation
  | ScheduledSimpleAutomation
  | EntityAutomation;

interface FunctionsListResponse {
  functions: Array<{
    name: string;
    deployment_id: string;
    entry: string;
    files: Array<{ path: string; content: string }>;
    automations: AutomationData[];
  }>;
}

interface ConnectorsListResponse {
  integrations: Array<{
    integration_type: string;
    status: string;
    scopes: string[];
    user_email?: string;
  }>;
}

interface ConnectorSetResponse {
  redirect_url: string | null;
  connection_id: string | null;
  already_authorized: boolean;
  error?: "different_user";
  error_message?: string;
  other_user_email?: string;
}

interface ConnectorRemoveResponse {
  status: "removed";
  integration_type: string;
}

interface StripeInstallResponse {
  already_installed: boolean;
  claim_url: string | null;
}

interface StripeStatusResponse {
  stripe_mode: "sandbox" | "live" | null;
  sandbox_claim_url?: string | null;
}

interface StripeRemoveResponse {
  success: boolean;
}

interface AvailableIntegrationsListResponse {
  integrations: Array<{
    integration_type: string;
    display_name: string;
    description: string;
    connection_config_fields: Array<{
      name: string;
      display_name: string;
      description: string;
      placeholder: string;
      required: boolean;
      validation_pattern?: string | null;
      validation_error?: string | null;
    }>;
  }>;
}

interface CreateAppResponse {
  id: string;
  name: string;
}

// ─── DEPLOYMENTS TYPES ──────────────────────────────────────

interface DeploymentCreateResponse {
  deployment_id: string;
  /** This attempt's upload session. */
  session_id: string;
  /** Where the assets still owed should go; null/omitted = nothing owed. */
  asset_uploads?:
    | { type: "cf"; url: string; jwt: string; buckets: string[][] }
    | {
        type: "s3";
        uploads: Array<{
          path: string;
          content_type: string;
          content_length: number;
          url: string;
        }>;
      }
    | null;
  /** True once the server stages index.html with the presigned PUTs, so
   * finalize carries no file parts at all for a static build. */
  index_html_staged?: boolean;
  /** One presigned PUT per declared private source map the server accepted. */
  source_map_uploads?: Array<{
    bundle: string;
    url: string;
    content_type: string;
    content_length: number;
    checksum_sha256: string;
  }>;
}

interface DeploymentFinalizeResponse {
  deployment_id: string;
}

interface DeploymentPublishResponse {
  /** Served by the published-url route the CLI reads after publishing. */
  app_url: string;
}

/** A parsed part of a multipart/form-data request body. */
interface MultipartField {
  name: string;
  filename?: string;
  contentType?: string;
  data: Buffer;
}

/**
 * Minimal multipart/form-data parser for captured raw request bodies
 * (the global express.raw middleware buffers multipart bodies as-is).
 */
function parseMultipart(
  body: Buffer,
  contentTypeHeader: string,
): MultipartField[] {
  const boundaryMatch = /boundary=(?:"([^"]+)"|([^;]+))/.exec(
    contentTypeHeader,
  );
  if (!boundaryMatch) {
    throw new Error(`No multipart boundary in: ${contentTypeHeader}`);
  }
  const boundary = `--${boundaryMatch[1] ?? boundaryMatch[2]}`;

  const fields: MultipartField[] = [];
  const raw = body.toString("binary");
  const sections = raw.split(boundary).slice(1, -1); // drop preamble + closing "--"

  for (const section of sections) {
    const part = section.replace(/^\r\n/, "");
    const headerEnd = part.indexOf("\r\n\r\n");
    if (headerEnd === -1) continue;

    const headerBlock = part.slice(0, headerEnd);
    const data = Buffer.from(
      part.slice(headerEnd + 4).replace(/\r\n$/, ""),
      "binary",
    );

    const nameMatch = /name="([^"]*)"/.exec(headerBlock);
    const filenameMatch = /filename="([^"]*)"/.exec(headerBlock);
    const typeMatch = /content-type:\s*([^\r\n]+)/i.exec(headerBlock);

    fields.push({
      name: nameMatch?.[1] ?? "",
      filename: filenameMatch?.[1],
      contentType: typeMatch?.[1].trim(),
      data,
    });
  }

  return fields;
}

interface CapturedAssetUpload {
  authorization?: string;
  base64Query?: string;
  fields: MultipartField[];
}

/** A captured presigned-style asset PUT. */
interface CapturedPresignedUpload {
  path: string;
  authorization?: string;
  contentType?: string;
  contentLength?: string;
  checksumSha256?: string;
  data: Buffer;
}

interface ListProjectsResponse {
  id: string;
  name: string;
  user_description?: string | null;
  is_managed_source_code?: boolean;
}

interface WorkspaceResponse {
  id: string;
  name: string;
  user_role?: string | null;
  subscription_tier?: string | null;
  is_enterprise?: boolean | null;
}

interface MoveAppResponse {
  success?: boolean;
  message?: string;
  app_id?: string;
  new_workspace_id?: string;
}

interface ErrorResponse {
  status: number;
  body?: unknown;
}

// ─── ROUTE HANDLER TYPES ─────────────────────────────────────

type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

interface RouteEntry {
  method: Method;
  /** Express path pattern, e.g. /api/apps/:appId/entity-schemas */
  path: string;
  handler: (req: express.Request, res: express.Response) => void;
}

// ─── SERVER CLASS ────────────────────────────────────────────

/**
 * Lightweight Express HTTP server used in integration tests to simulate the Base44 API.
 *
 * Each test registers expected responses via `mock*` helpers, calls `apply()` to
 * activate the routes, then spawns the CLI binary with `BASE44_API_URL` pointed at
 * this server so all HTTP traffic is intercepted locally.
 *
 * @example
 * ```typescript
 * const server = new TestAPIServer("my-app-id");
 * await server.start();
 *
 * server.mockEntitiesPush({ created: ["User"], updated: [], deleted: [] });
 * server.apply(); // register routes before spawning the binary
 *
 * // binary is spawned with BASE44_API_URL=http://localhost:<port>
 *
 * await server.stop();
 * ```
 */
export class TestAPIServer {
  private pendingRoutes: RouteEntry[] = [];
  private app: express.Application;
  private server: Server | null = null;
  private _port = 0;

  constructor(readonly appId: string) {
    this.app = express();
    this.app.use(express.json());
    this.app.use(express.raw({ type: "*/*", limit: "50mb" }));
  }

  get baseUrl(): string {
    return `http://localhost:${this._port}`;
  }

  // ─── LIFECYCLE ───────────────────────────────────────────

  async start(): Promise<void> {
    this._port = await getPort();
    await new Promise<void>((resolve, reject) => {
      this.server = createServer(this.app);
      this.server.listen(this._port, "127.0.0.1", () => resolve());
      this.server.on("error", reject);
    });
  }

  async stop(): Promise<void> {
    if (this.server) {
      await new Promise<void>((resolve, reject) => {
        this.server!.close((err) => (err ? reject(err) : resolve()));
      });
      this.server = null;
    }
    this.pendingRoutes = [];
  }

  /**
   * Register all accumulated mock routes on the Express app.
   * Call this after all mock* methods, before spawning the binary.
   */
  apply(): void {
    for (const entry of this.pendingRoutes) {
      const method = entry.method.toLowerCase() as
        | "get"
        | "post"
        | "put"
        | "patch"
        | "delete";
      this.app[method](entry.path, entry.handler);
    }
    this.pendingRoutes = [];
  }

  // ─── PRIVATE HELPERS ─────────────────────────────────────

  private addRoute(
    method: Method,
    path: string,
    body: unknown,
    status = 200,
  ): this {
    this.pendingRoutes.push({
      method,
      path,
      handler: (_req, res) => {
        res.status(status).json(body);
      },
    });
    return this;
  }

  private addErrorRoute(
    method: Method,
    path: string,
    error: ErrorResponse,
  ): this {
    return this.addRoute(
      method,
      path,
      error.body ?? { error: "Error" },
      error.status,
    );
  }

  // ─── AUTH ENDPOINTS ──────────────────────────────────────

  mockDeviceCode(response: DeviceCodeResponse): this {
    return this.addRoute("POST", "/oauth/device/code", response);
  }

  mockToken(response: TokenResponse): this {
    return this.addRoute("POST", "/oauth/token", response);
  }

  mockUserInfo(response: UserInfoResponse): this {
    return this.addRoute("GET", "/oauth/userinfo", response);
  }

  /** Mock GET /api/apps/{appId}/auth/token - Exchange platform token for app user token */
  mockAuthToken(token: string): this {
    return this.addRoute("GET", `/api/apps/${this.appId}/auth/token`, {
      token,
    });
  }

  // ─── APP-SCOPED ENDPOINTS ────────────────────────────────

  mockEntitiesPush(response: EntitiesPushResponse): this {
    return this.addRoute(
      "PUT",
      `/api/apps/${this.appId}/entity-schemas`,
      response,
    );
  }

  mockFunctionsPush(response: FunctionsPushResponse): this {
    return this.addRoute(
      "PUT",
      `/api/apps/${this.appId}/backend-functions`,
      response,
    );
  }

  mockFunctionsList(response: FunctionsListResponse): this {
    return this.addRoute(
      "GET",
      `/api/apps/${this.appId}/backend-functions`,
      response,
    );
  }

  /** Mock DELETE /api/apps/{appId}/backend-functions/{name} - Delete single function */
  mockSingleFunctionDelete(): this {
    this.pendingRoutes.push({
      method: "DELETE",
      path: `/api/apps/${this.appId}/backend-functions/:name`,
      handler: (_req, res) => {
        res.status(204).end();
      },
    });
    return this;
  }

  /** Mock PUT /api/apps/{appId}/backend-functions/{name} - Deploy single function */
  mockSingleFunctionDeploy(response: SingleFunctionDeployResponse): this {
    return this.addRoute(
      "PUT",
      `/api/apps/${this.appId}/backend-functions/:name`,
      response,
    );
  }

  mockSiteDeploy(response: SiteDeployResponse): this {
    return this.addRoute(
      "POST",
      `/api/apps/${this.appId}/deploy-dist`,
      response,
    );
  }

  mockSiteUrl(response: SiteUrlResponse): this {
    return this.addRoute(
      "GET",
      `/api/apps/platform/${this.appId}/published-url`,
      response,
    );
  }

  mockAgentsPush(response: AgentsPushResponse): this {
    return this.addRoute(
      "PUT",
      `/api/apps/${this.appId}/agent-configs`,
      response,
    );
  }

  mockAgentsFetch(response: AgentsFetchResponse): this {
    return this.addRoute(
      "GET",
      `/api/apps/${this.appId}/agent-configs`,
      response,
    );
  }

  // ─── AGENT SKILLS ENDPOINTS ──────────────────────────────

  /** Mock GET /api/apps/{appId}/agent-skills - fetch remote agent skills (also used internally by push to reconcile) */
  mockAgentSkillsFetch(response: AgentSkillsFetchResponse): this {
    return this.addRoute(
      "GET",
      `/api/apps/${this.appId}/agent-skills`,
      response,
    );
  }

  /** Mock POST /api/apps/{appId}/agent-skills - create a skill */
  mockAgentSkillsCreate(): this {
    return this.addRoute(
      "POST",
      `/api/apps/${this.appId}/agent-skills`,
      {},
      201,
    );
  }

  /** Mock PUT /api/apps/{appId}/agent-skills/{name} - update a skill */
  mockAgentSkillsUpdate(): this {
    return this.addRoute(
      "PUT",
      `/api/apps/${this.appId}/agent-skills/:name`,
      {},
    );
  }

  /** Mock DELETE /api/apps/{appId}/agent-skills/{name} - delete a skill */
  mockAgentSkillsDelete(): this {
    return this.addRoute(
      "DELETE",
      `/api/apps/${this.appId}/agent-skills/:name`,
      {},
      204,
    );
  }

  mockAgentSkillsFetchError(error: ErrorResponse): this {
    return this.addErrorRoute(
      "GET",
      `/api/apps/${this.appId}/agent-skills`,
      error,
    );
  }

  // ─── CONNECTOR ENDPOINTS ─────────────────────────────────

  mockConnectorsList(response: ConnectorsListResponse): this {
    return this.addRoute(
      "GET",
      `/api/apps/${this.appId}/external-auth/list`,
      response,
    );
  }

  mockConnectorSet(response: ConnectorSetResponse): this {
    return this.addRoute(
      "PUT",
      `/api/apps/${this.appId}/external-auth/integrations/:type`,
      {
        error: null,
        error_message: null,
        other_user_email: null,
        ...response,
      },
    );
  }

  mockConnectorRemove(response: ConnectorRemoveResponse): this {
    return this.addRoute(
      "DELETE",
      `/api/apps/${this.appId}/external-auth/integrations/:type/remove`,
      response,
    );
  }

  mockAvailableIntegrationsList(
    response: AvailableIntegrationsListResponse,
  ): this {
    return this.addRoute(
      "GET",
      `/api/apps/${this.appId}/external-auth/available-integrations`,
      response,
    );
  }

  // ─── STRIPE ENDPOINTS ──────────────────────────────────────

  mockStripeInstall(response: StripeInstallResponse): this {
    return this.addRoute(
      "POST",
      `/api/apps/${this.appId}/payments/stripe/install`,
      response,
    );
  }

  mockStripeStatus(response: StripeStatusResponse): this {
    return this.addRoute(
      "GET",
      `/api/apps/${this.appId}/payments/stripe/status`,
      response,
    );
  }

  mockStripeRemove(response: StripeRemoveResponse): this {
    return this.addRoute(
      "DELETE",
      `/api/apps/${this.appId}/payments/stripe`,
      response,
    );
  }

  mockFunctionLogs(functionName: string, response: FunctionLogsResponse): this {
    return this.addRoute(
      "GET",
      `/api/apps/${this.appId}/functions-mgmt/${encodeURIComponent(functionName)}/logs`,
      response,
    );
  }

  // ─── WORKFLOW ENDPOINTS ───────────────────────────────────

  /** Captured query params of workflow runs requests. */
  readonly workflowRunsRequests: Record<string, string>[] = [];

  /** Captured query params of workflows list requests. */
  readonly workflowsListRequests: Record<string, string>[] = [];

  mockWorkflowsList(response: WorkflowsListResponse): this {
    this.pendingRoutes.push({
      method: "GET",
      path: `/api/apps/${this.appId}/workflows`,
      handler: (req, res) => {
        this.workflowsListRequests.push(
          Object.fromEntries(
            Object.entries(req.query).map(([key, value]) => [
              key,
              String(value),
            ]),
          ),
        );
        res.status(200).json(response);
      },
    });
    return this;
  }

  mockWorkflowsListError(error: ErrorResponse): this {
    return this.addErrorRoute(
      "GET",
      `/api/apps/${this.appId}/workflows`,
      error,
    );
  }

  mockWorkflowRuns(response: WorkflowRunsResponse): this {
    this.pendingRoutes.push({
      method: "GET",
      path: `/api/apps/${this.appId}/workflows/runs`,
      handler: (req, res) => {
        this.workflowRunsRequests.push(
          Object.fromEntries(
            Object.entries(req.query).map(([key, value]) => [
              key,
              String(value),
            ]),
          ),
        );
        res.status(200).json(response);
      },
    });
    return this;
  }

  mockWorkflowRunsError(error: ErrorResponse): this {
    return this.addErrorRoute(
      "GET",
      `/api/apps/${this.appId}/workflows/runs`,
      error,
    );
  }

  // ─── DEPLOYMENT ENDPOINTS ─────────────────────────────────

  /** Captured JSON bodies of POST deployments requests. */
  readonly deploymentCreateRequests: unknown[] = [];
  /** Captured asset bucket uploads (POST to the upload_url). */
  readonly assetUploadRequests: CapturedAssetUpload[] = [];
  /** Captured presigned-style asset PUTs (see mockPresignedUpload). */
  readonly presignedUploadRequests: CapturedPresignedUpload[] = [];
  /** Captured multipart fields of finalize requests. */
  readonly finalizeRequests: MultipartField[][] = [];

  /** Captured query strings of finalize requests, for the session id. */
  readonly finalizeQueries: Record<string, unknown>[] = [];

  /** Commits whose builds a publish was asked to serve, in call order. */
  readonly publishedCommits: string[] = [];

  /**
   * Mock POST /api/apps/{appId}/deployments. Captures the JSON request body
   * in `deploymentCreateRequests`.
   */
  mockDeploymentCreate(response: DeploymentCreateResponse): this {
    this.pendingRoutes.push({
      method: "POST",
      path: `/api/apps/${this.appId}/deployments`,
      handler: (req, res) => {
        this.deploymentCreateRequests.push(req.body);
        res.status(200).json(response);
      },
    });
    return this;
  }

  /**
   * Same as {@link mockDeploymentCreate}, but signs each declared `source_maps`
   * entry a PUT at `/presigned/source-maps/<bundle>` in `source_map_uploads`,
   * except the bundles in `options.leaveOutSourceMaps` — what the server does
   * with a map that is too large, past the allowance, or already stored.
   */
  mockDeploymentCreateSigningSourceMaps(
    response: Omit<DeploymentCreateResponse, "source_map_uploads">,
    options: { leaveOutSourceMaps?: string[] } = {},
  ): this {
    this.pendingRoutes.push({
      method: "POST",
      path: `/api/apps/${this.appId}/deployments`,
      handler: (req, res) => {
        this.deploymentCreateRequests.push(req.body);
        const declared =
          (
            req.body as {
              source_maps?: Array<{
                bundle: string;
                size: number;
                digest: string;
              }>;
            }
          ).source_maps ?? [];
        res.status(200).json({
          ...response,
          source_map_uploads: declared
            .filter((map) => !options.leaveOutSourceMaps?.includes(map.bundle))
            .map((map) => ({
              bundle: map.bundle,
              url: `${this.baseUrl}/presigned/source-maps/${map.bundle}`,
              // Not JSON, though a map is: this server would parse it.
              content_type: "application/x-base44-source-map",
              content_length: map.size,
              checksum_sha256: Buffer.from(
                map.digest.replace("sha256:", ""),
                "hex",
              ).toString("base64"),
            })),
        });
      },
    });
    return this;
  }

  /**
   * Register a Cloudflare-style assets upload endpoint: serves
   * POST /cf-assets/upload — point the cf arm's `url` at
   * `${baseUrl}/cf-assets/upload`. Captures each request in
   * `assetUploadRequests`.
   */
  mockAssetUpload(completionJwt: string): this {
    return this.mockAssetUploadAfterFailures(0, completionJwt);
  }

  /**
   * Same target as {@link mockAssetUpload}, but the first `failures` requests
   * answer 503. Every attempt is still recorded, so a spec can assert what the
   * retried request carried.
   */
  mockAssetUploadAfterFailures(failures: number, completionJwt: string): this {
    let seen = 0;
    this.pendingRoutes.push({
      method: "POST",
      path: "/cf-assets/upload",
      handler: (req, res) => {
        this.assetUploadRequests.push({
          authorization: req.headers.authorization,
          base64Query: String(req.query.base64 ?? ""),
          fields: parseMultipart(
            req.body as Buffer,
            req.headers["content-type"] ?? "",
          ),
        });
        seen++;
        if (seen <= failures) {
          res.status(503).json({ error: "Service Unavailable" });
          return;
        }
        res.status(201).json({ result: { jwt: completionJwt } });
      },
    });
    return this;
  }

  /**
   * Register a presigned-style PUT target for a static asset: serves
   * PUT /presigned{path} — point `asset_uploads[].url` at
   * `${baseUrl}/presigned{path}` — capturing the raw body, Content-Type,
   * and any Authorization header in `presignedUploadRequests`.
   */
  mockPresignedUpload(path: string): this {
    this.pendingRoutes.push({
      method: "PUT",
      path: `/presigned${path}`,
      handler: (req, res) => {
        this.presignedUploadRequests.push({
          path,
          authorization: req.headers.authorization,
          contentType: req.headers["content-type"],
          contentLength: req.headers["content-length"],
          checksumSha256: req.headers["x-amz-checksum-sha256"] as
            | string
            | undefined,
          data: req.body as Buffer,
        });
        res.status(200).end();
      },
    });
    return this;
  }

  // ─── VERSION ENDPOINTS ────────────────────────────────────

  /** Captured JSON bodies of POST versions (declare) requests. */
  readonly versionDeclareRequests: unknown[] = [];
  /** Captured JSON bodies of PATCH environments/{name} requests. */
  readonly versionDeployRequests: unknown[] = [];
  /** Captured environment names the PATCH addressed. */
  readonly environmentNames: string[] = [];

  /**
   * Mock POST /api/apps/{appId}/versions. `uploads` is built from the declared
   * files, pointed at this server's own presigned-style PUT targets, so a test
   * exercises the real declare -> upload -> finalize order.
   *
   * Declared `source_maps` are each signed a PUT at `/presigned/source-maps/<bundle>`,
   * except the bundles in `options.leaveOutSourceMaps` — what the server does
   * with a map it drops, or records as too large or omitted.
   *
   * A file or map whose digest is in `options.storedDigests` is still signed,
   * and marked `stored: true`: the platform keeps each file once per app under
   * its sha256, so what it already has is a matter of bytes, not of path.
   */
  mockVersionDeclare(
    sessionId: string,
    options: { leaveOutSourceMaps?: string[]; storedDigests?: string[] } = {},
  ): this {
    const stored = (digest: string) =>
      options.storedDigests?.includes(digest) ? { stored: true } : {};
    this.pendingRoutes.push({
      method: "POST",
      path: `/api/apps/${this.appId}/versions`,
      handler: (req, res) => {
        const body = req.body as {
          assets: Array<{ path: string; size: number; digest: string }>;
          site_worker?: {
            modules: Array<{ path: string; size: number; digest: string }>;
            assets: Array<{ path: string; size: number; digest: string }>;
          };
          backend_bundles?: Array<{ module: { size: number; digest: string } }>;
          actors?: Array<{
            name: string;
            module: { size: number; digest: string };
          }>;
          source_maps?: Array<{ bundle: string; size: number; digest: string }>;
        };
        this.versionDeclareRequests.push(body);
        // The app's assets, then the Worker's modules, then each bundle's module
        // at a path the server names, then each actor's — the slot order the
        // server signs them in, which is what the client pairs uploads against.
        const declared = [
          ...body.assets,
          ...(body.site_worker?.modules ?? []),
          ...(body.backend_bundles ?? []).map((bundle, index) => ({
            path: `backend-bundles/${index}.mjs`,
            ...bundle.module,
          })),
          ...(body.actors ?? []).map((actor) => ({
            path: `actors/${actor.name}.mjs`,
            ...actor.module,
          })),
        ];
        res.status(200).json({
          session_id: sessionId,
          uploads: declared.map((file) => ({
            path: file.path,
            url: `${this.baseUrl}/presigned/${file.path}`,
            content_type: "application/octet-stream",
            content_length: file.size,
            checksum_sha256: Buffer.from(
              file.digest.replace("sha256:", ""),
              "hex",
            ).toString("base64"),
            ...stored(file.digest),
          })),
          ...(body.source_maps
            ? {
                source_map_uploads: body.source_maps
                  .filter(
                    (map) => !options.leaveOutSourceMaps?.includes(map.bundle),
                  )
                  .map((map) => ({
                    bundle: map.bundle,
                    url: `${this.baseUrl}/presigned/source-maps/${map.bundle}`,
                    // Not JSON, though a map is: this server would parse it.
                    content_type: "application/x-base44-source-map",
                    content_length: map.size,
                    checksum_sha256: Buffer.from(
                      map.digest.replace("sha256:", ""),
                      "hex",
                    ).toString("base64"),
                    ...stored(map.digest),
                  })),
              }
            : {}),
        });
      },
    });
    return this;
  }

  mockVersionFinalize(response: {
    version_id: string;
    manifest_hash: string;
  }): this {
    return this.addRoute(
      "POST",
      `/api/apps/${this.appId}/versions/:sessionId/finalize`,
      response,
    );
  }

  mockEnvironmentSet(response: {
    name: string;
    version_id: string;
    manifest_hash: string;
    deployment_id: string;
  }): this {
    this.pendingRoutes.push({
      method: "PATCH",
      path: `/api/apps/${this.appId}/environments/:name`,
      handler: (req, res) => {
        this.versionDeployRequests.push(req.body);
        this.environmentNames.push(String(req.params.name));
        res.status(200).json(response);
      },
    });
    return this;
  }

  mockVersionDeclareError(error: ErrorResponse): this {
    return this.addErrorRoute(
      "POST",
      `/api/apps/${this.appId}/versions`,
      error,
    );
  }

  /** Mock the Cloudflare assets endpoint to always fail with the given error. */
  mockAssetUploadError(error: ErrorResponse): this {
    return this.addErrorRoute("POST", "/cf-assets/upload", error);
  }

  /**
   * Mock POST /api/apps/{appId}/deployments/{id}/finalize. Captures the
   * multipart fields in `finalizeRequests`.
   */
  mockDeploymentFinalize(response: DeploymentFinalizeResponse): this {
    this.pendingRoutes.push({
      method: "POST",
      path: `/api/apps/${this.appId}/deployments/:deploymentId/finalize`,
      handler: (req, res) => {
        this.finalizeRequests.push(
          parseMultipart(req.body as Buffer, req.headers["content-type"] ?? ""),
        );
        this.finalizeQueries.push({ ...req.query });
        res.status(200).json(response);
      },
    });
    return this;
  }

  /**
   * Serves the publish that puts a deployed commit live (`/deploy` given a
   * `git_commit_hash`), capturing the commits it was called with in
   * `publishedCommits`, and the published URL the CLI reads after it.
   */
  mockDeploymentPublish(
    response: Partial<DeploymentPublishResponse> = {},
  ): this {
    const { app_url = `https://${this.appId}.base44.app`, ...rest } = response;
    this.pendingRoutes.push({
      method: "POST",
      path: `/api/apps/${this.appId}/deploy`,
      handler: (req, res) => {
        const gitHash = String(req.body?.git_commit_hash);
        this.publishedCommits.push(gitHash);
        // What a logged-in user gets: the editor's full app, not the slim
        // record an API key gets, so it names neither the commit nor the time.
        res.status(200).json({
          id: this.appId,
          last_deployed_git_commit_hash: gitHash,
          last_deployed_source_type: "git",
          ...rest,
        });
      },
    });
    return this.mockSiteUrl({ url: app_url });
  }

  /** Answers a publish with an error, e.g. a commit whose build is missing. */
  mockDeploymentPublishError(status: number, body: unknown): this {
    this.pendingRoutes.push({
      method: "POST",
      path: `/api/apps/${this.appId}/deploy`,
      handler: (req, res) => {
        this.publishedCommits.push(String(req.body?.git_commit_hash));
        res.status(status).json(body);
      },
    });
    return this;
  }

  // ─── SECRETS ENDPOINTS ───────────────────────────────────

  mockSecretsList(response: SecretsListResponse): this {
    return this.addRoute("GET", `/api/apps/${this.appId}/secrets`, response);
  }

  mockSecretsSet(response: SecretsSetResponse): this {
    return this.addRoute("POST", `/api/apps/${this.appId}/secrets`, response);
  }

  mockSecretsDelete(response: SecretsDeleteResponse): this {
    return this.addRoute("DELETE", `/api/apps/${this.appId}/secrets`, response);
  }

  // ─── GENERAL ENDPOINTS ───────────────────────────────────

  /** Captured JSON bodies of POST /api/apps requests. */
  readonly createAppRequests: unknown[] = [];

  mockCreateApp(response: CreateAppResponse): this {
    this.pendingRoutes.push({
      method: "POST",
      path: "/api/apps",
      handler: (req, res) => {
        this.createAppRequests.push(req.body);
        res.status(200).json(response);
      },
    });
    return this;
  }

  mockListProjects(response: ListProjectsResponse[]): this {
    return this.addRoute("GET", "/api/apps", response);
  }

  /** Mock GET /api/workspace/workspaces - List the user's workspaces */
  mockListWorkspaces(workspaces: WorkspaceResponse[]): this {
    return this.addRoute("GET", "/api/workspace/workspaces", { workspaces });
  }

  mockListWorkspacesError(error: ErrorResponse): this {
    return this.addErrorRoute("GET", "/api/workspace/workspaces", error);
  }

  /** Mock POST /api/apps/{appId}/metadata/move-to-workspace - Move an app */
  mockMoveApp(response: MoveAppResponse): this {
    return this.addRoute(
      "POST",
      `/api/apps/${this.appId}/metadata/move-to-workspace`,
      response,
    );
  }

  mockMoveAppError(error: ErrorResponse): this {
    return this.addErrorRoute(
      "POST",
      `/api/apps/${this.appId}/metadata/move-to-workspace`,
      error,
    );
  }

  mockProjectEject(tarContent: Uint8Array = new Uint8Array()): this {
    this.pendingRoutes.push({
      method: "GET",
      path: `/api/apps/${this.appId}/eject`,
      handler: (_req, res) => {
        res.setHeader("Content-Type", "application/gzip");
        res.status(200).send(Buffer.from(tarContent));
      },
    });
    return this;
  }

  /**
   * Register a generic error response for any method/path combination.
   */
  mockError(
    method: "get" | "post" | "put" | "delete",
    path: string,
    error: ErrorResponse,
  ): this {
    return this.addErrorRoute(method.toUpperCase() as Method, path, error);
  }

  /**
   * Register a custom Express handler for advanced scenarios (e.g. stateful
   * responses that change behaviour across retries).
   */
  mockRoute(
    method: Method,
    path: string,
    handler: (req: express.Request, res: express.Response) => void,
  ): this {
    this.pendingRoutes.push({ method, path, handler });
    return this;
  }

  // ─── ERROR RESPONSES ─────────────────────────────────────

  mockEntitiesPushError(error: ErrorResponse): this {
    return this.addErrorRoute(
      "PUT",
      `/api/apps/${this.appId}/entity-schemas`,
      error,
    );
  }

  mockFunctionsListError(error: ErrorResponse): this {
    return this.addErrorRoute(
      "GET",
      `/api/apps/${this.appId}/backend-functions`,
      error,
    );
  }

  /** Mock single function deploy to return an error */
  mockSingleFunctionDeployError(error: ErrorResponse): this {
    return this.addErrorRoute(
      "PUT",
      `/api/apps/${this.appId}/backend-functions/:name`,
      error,
    );
  }

  /** Mock single function delete to return an error */
  mockSingleFunctionDeleteError(error: ErrorResponse): this {
    return this.addErrorRoute(
      "DELETE",
      `/api/apps/${this.appId}/backend-functions/:name`,
      error,
    );
  }

  mockDeploymentCreateError(error: ErrorResponse): this {
    return this.addErrorRoute(
      "POST",
      `/api/apps/${this.appId}/deployments`,
      error,
    );
  }

  mockSiteUrlError(error: ErrorResponse): this {
    return this.addErrorRoute(
      "GET",
      `/api/apps/platform/${this.appId}/published-url`,
      error,
    );
  }

  mockAgentsPushError(error: ErrorResponse): this {
    return this.addErrorRoute(
      "PUT",
      `/api/apps/${this.appId}/agent-configs`,
      error,
    );
  }

  mockAgentsFetchError(error: ErrorResponse): this {
    return this.addErrorRoute(
      "GET",
      `/api/apps/${this.appId}/agent-configs`,
      error,
    );
  }

  mockFunctionLogsError(functionName: string, error: ErrorResponse): this {
    return this.addErrorRoute(
      "GET",
      `/api/apps/${this.appId}/functions-mgmt/${encodeURIComponent(functionName)}/logs`,
      error,
    );
  }

  mockSecretsListError(error: ErrorResponse): this {
    return this.addErrorRoute("GET", `/api/apps/${this.appId}/secrets`, error);
  }

  mockSecretsSetError(error: ErrorResponse): this {
    return this.addErrorRoute("POST", `/api/apps/${this.appId}/secrets`, error);
  }

  mockSecretsDeleteError(error: ErrorResponse): this {
    return this.addErrorRoute(
      "DELETE",
      `/api/apps/${this.appId}/secrets`,
      error,
    );
  }

  mockConnectorsListError(error: ErrorResponse): this {
    return this.addErrorRoute(
      "GET",
      `/api/apps/${this.appId}/external-auth/list`,
      error,
    );
  }

  mockConnectorSetError(error: ErrorResponse): this {
    return this.addErrorRoute(
      "PUT",
      `/api/apps/${this.appId}/external-auth/integrations/:type`,
      error,
    );
  }

  mockStripeInstallError(error: ErrorResponse): this {
    return this.addErrorRoute(
      "POST",
      `/api/apps/${this.appId}/payments/stripe/install`,
      error,
    );
  }

  mockAvailableIntegrationsListError(error: ErrorResponse): this {
    return this.addErrorRoute(
      "GET",
      `/api/apps/${this.appId}/external-auth/available-integrations`,
      error,
    );
  }
}
