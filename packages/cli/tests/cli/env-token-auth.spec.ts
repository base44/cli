import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { sign } from "jsonwebtoken";
import { describe, expect, it } from "vitest";
import { fixture, setupCLITests } from "./testkit/index.js";

const APP_ID = "test-app-id";

/** Build a signed JWT with the given claims (seeding decodes, never verifies). */
function makeJwt(claims: Record<string, unknown>): string {
  return sign(claims, "test-secret");
}

describe("env credential seeding", () => {
  const t = setupCLITests();

  const futureExp = () => Math.floor(Date.now() / 1000) + 3600;

  it("seeds a standard auth.json from env credentials", async () => {
    // No givenLoggedIn(): the only credentials are env vars. The ensureAuth
    // middleware should decode them and write a standard auth file.
    const exp = futureExp();
    const jwt = makeJwt({ sub: "alice@example.com", exp });
    t.givenEnv({
      BASE44_ACCESS_TOKEN: jwt,
      BASE44_REFRESH_TOKEN: "refresh-xyz",
    });
    t.api.mockUserInfo({ email: "alice@example.com", name: "Alice" });

    const result = await t.run("whoami");

    t.expectResult(result).toSucceed();

    const auth = await t.readAuthFile();
    expect(auth).toMatchObject({
      accessToken: jwt,
      refreshToken: "refresh-xyz",
      email: "alice@example.com",
      name: "alice@example.com",
      expiresAt: exp * 1000,
    });
  });

  it("shows the seeded identity in whoami", async () => {
    t.givenEnv({
      BASE44_ACCESS_TOKEN: makeJwt({
        sub: "alice@example.com",
        exp: futureExp(),
      }),
      BASE44_REFRESH_TOKEN: "refresh-xyz",
    });
    t.api.mockUserInfo({ email: "alice@example.com", name: "Alice" });

    const result = await t.run("whoami");

    t.expectResult(result).toSucceed();
    t.expectResult(result).toContain("alice@example.com");
  });

  it("uses the seeded token as the bearer for API calls", async () => {
    await t.givenProject(fixture("with-entities"));
    const jwt = makeJwt({ sub: "alice@example.com", exp: futureExp() });
    t.givenEnv({
      BASE44_ACCESS_TOKEN: jwt,
      BASE44_REFRESH_TOKEN: "refresh-xyz",
    });

    let authHeader: string | undefined;
    t.api.mockRoute("PUT", `/api/apps/${APP_ID}/entity-schemas`, (req, res) => {
      authHeader = req.headers.authorization;
      res.status(200).json({ created: ["customer"], updated: [], deleted: [] });
    });

    const result = await t.run("entities", "push", "--yes");

    t.expectResult(result).toSucceed();
    expect(authHeader).toBe(`Bearer ${jwt}`);
  });

  it("shows workspace API key auth in whoami without a stored login", async () => {
    t.givenEnv({
      BASE44_API_KEY:
        "b44k_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    });

    const result = await t.run("whoami");

    t.expectResult(result).toSucceed();
    t.expectResult(result).toContain("Using workspace API key: b44k_aaaaa");
    expect(await t.readAuthFile()).toBeNull();
  });

  it("says why a BASE44_API_KEY without the workspace prefix did not sign in", async () => {
    t.givenEnv({ BASE44_API_KEY: "not-a-workspace-key" });

    const result = await t.run("whoami");

    t.expectResult(result).toFail();
    t.expectResult(result).toContain("not a workspace API key");
    t.expectResult(result).toContain("b44k_");
  });

  it("uses BASE44_API_KEY as the api_key header for API calls", async () => {
    await t.givenProject(fixture("with-entities"));
    const workspaceApiKey =
      "b44k_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    t.givenEnv({ BASE44_API_KEY: workspaceApiKey });

    let apiKeyHeader: string | undefined;
    let authHeader: string | undefined;
    t.api.mockRoute("PUT", `/api/apps/${APP_ID}/entity-schemas`, (req, res) => {
      apiKeyHeader = req.headers.api_key as string | undefined;
      authHeader = req.headers.authorization;
      res.status(200).json({ created: ["customer"], updated: [], deleted: [] });
    });

    const result = await t.run("entities", "push", "--yes");

    t.expectResult(result).toSucceed();
    expect(apiKeyHeader).toBe(workspaceApiKey);
    expect(authHeader).toBeUndefined();
    expect(await t.readAuthFile()).toBeNull();
  });

  it("gives a workspace-key hint (not 'base44 login') on a rejected key", async () => {
    await t.givenProject(fixture("with-entities"));
    t.givenEnv({
      BASE44_API_KEY:
        "b44k_cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
    });
    t.api.mockEntitiesPushError({
      status: 401,
      body: { error: "Unauthorized", detail: "Invalid API key" },
    });

    const result = await t.run("entities", "push", "--yes");

    t.expectResult(result).toFail();
    t.expectResult(result).toContain("workspace API key");
    t.expectResult(result).toNotContain("base44 login");
  });

  it("skips the connectors-list call on deploy when no connectors are configured", async () => {
    // Workspace keys are forbidden from the connectors-list endpoint, so with
    // no connectors configured the reconcile pass must be skipped entirely. The
    // 403 mock proves the call never happens — deploy still succeeds.
    await t.givenProject(fixture("with-entities"));
    t.givenEnv({
      BASE44_API_KEY:
        "b44k_dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd",
    });
    t.api.mockEntitiesPush({
      created: ["Customer", "Product"],
      updated: [],
      deleted: [],
    });
    t.api.mockAgentsPush({ created: [], updated: [], deleted: [] });
    t.api.mockConnectorsListError({
      status: 403,
      body: { error: "Forbidden", detail: "Workspace keys cannot list" },
    });

    const result = await t.run("deploy", "-y");

    t.expectResult(result).toSucceed();
    t.expectResult(result).toContain("App deployed successfully");
  });

  it("pushes auth config through the deployment endpoint with a workspace API key", async () => {
    await t.givenProject(fixture("with-entities"));
    const authDir = join(t.getTempDir(), "project", "base44", "auth");
    await mkdir(authDir, { recursive: true });
    await writeFile(
      join(authDir, "config.jsonc"),
      JSON.stringify({
        enableUsernamePassword: true,
        enableGoogleLogin: false,
        enableMicrosoftLogin: false,
        enableFacebookLogin: false,
        enableAppleLogin: false,
        ssoProviderName: null,
        enableSSOLogin: false,
        googleOAuthMode: "default",
        googleOAuthClientId: null,
        useWorkspaceSSO: false,
      }),
    );

    const workspaceApiKey =
      "b44k_eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
    t.givenEnv({ BASE44_API_KEY: workspaceApiKey });
    t.api.mockEntitiesPush({
      created: ["Customer", "Product"],
      updated: [],
      deleted: [],
    });
    t.api.mockAgentsPush({ created: [], updated: [], deleted: [] });

    let deploymentAuthConfigBody: unknown;
    let deploymentApiKeyHeader: string | undefined;
    let genericAppUpdateCalled = false;
    t.api.mockRoute(
      "PUT",
      `/api/apps/${APP_ID}/deployment/auth-configuration`,
      (req, res) => {
        deploymentAuthConfigBody = req.body;
        deploymentApiKeyHeader = req.headers.api_key as string | undefined;
        res.status(200).json({ name: "auth_config", hash: "auth-hash" });
      },
    );
    t.api.mockRoute("PUT", `/api/apps/${APP_ID}`, (_req, res) => {
      genericAppUpdateCalled = true;
      res.status(500).json({ error: "Unexpected generic app update" });
    });

    const result = await t.run("deploy", "-y");

    t.expectResult(result).toSucceed();
    expect(deploymentApiKeyHeader).toBe(workspaceApiKey);
    expect(deploymentAuthConfigBody).toMatchObject({
      enable_username_password: true,
      enable_google_login: false,
    });
    expect(deploymentAuthConfigBody).not.toHaveProperty("auth_config");
    expect(genericAppUpdateCalled).toBe(false);
  });

  it("ignores a non-workspace BASE44_API_KEY when OAuth auth exists", async () => {
    await t.givenLoggedInWithProject(fixture("with-entities"));
    t.givenEnv({ BASE44_API_KEY: "not-a-workspace-key" });

    let apiKeyHeader: string | undefined;
    let authHeader: string | undefined;
    t.api.mockRoute("PUT", `/api/apps/${APP_ID}/entity-schemas`, (req, res) => {
      apiKeyHeader = req.headers.api_key as string | undefined;
      authHeader = req.headers.authorization;
      res.status(200).json({ created: ["customer"], updated: [], deleted: [] });
    });

    const result = await t.run("entities", "push", "--yes");

    t.expectResult(result).toSucceed();
    expect(apiKeyHeader).toBeUndefined();
    expect(authHeader).toBe("Bearer test-access-token");
  });

  it("does not seed auth.json from a lone access token", async () => {
    // Access token without a refresh token is a per-process credential (e.g.
    // injected into a shared sandbox for one command): it must never persist.
    t.givenEnv({
      BASE44_ACCESS_TOKEN: makeJwt({
        sub: "alice@example.com",
        exp: futureExp(),
      }),
    });
    t.api.mockUserInfo({ email: "alice@example.com", name: "Alice" });

    const result = await t.run("whoami");

    t.expectResult(result).toSucceed();
    t.expectResult(result).toContain("alice@example.com");
    expect(await t.readAuthFile()).toBeNull();
  });

  it("uses a lone access token as the bearer without touching a stored login", async () => {
    await t.givenLoggedInWithProject(fixture("with-entities"));
    const authBefore = await t.readAuthFile();
    const jwt = makeJwt({ sub: "alice@example.com", exp: futureExp() });
    t.givenEnv({ BASE44_ACCESS_TOKEN: jwt });

    let authHeader: string | undefined;
    t.api.mockRoute("PUT", `/api/apps/${APP_ID}/entity-schemas`, (req, res) => {
      authHeader = req.headers.authorization;
      res.status(200).json({ created: ["customer"], updated: [], deleted: [] });
    });

    const result = await t.run("entities", "push", "--yes");

    t.expectResult(result).toSucceed();
    expect(authHeader).toBe(`Bearer ${jwt}`);
    expect(await t.readAuthFile()).toEqual(authBefore);
  });

  it("does not refresh or delete a stored login when a lone access token is rejected", async () => {
    await t.givenLoggedInWithProject(fixture("with-entities"));
    const authBefore = await t.readAuthFile();
    t.givenEnv({
      BASE44_ACCESS_TOKEN: makeJwt({
        sub: "alice@example.com",
        exp: futureExp(),
      }),
    });
    t.api.mockEntitiesPushError({
      status: 401,
      body: { error: "Unauthorized", detail: "Token expired" },
    });
    let refreshCalled = false;
    t.api.mockRoute("POST", "/oauth/token", (_req, res) => {
      refreshCalled = true;
      res.status(500).json({ error: "Unexpected refresh" });
    });

    const result = await t.run("entities", "push", "--yes");

    t.expectResult(result).toFail();
    expect(refreshCalled).toBe(false);
    expect(await t.readAuthFile()).toEqual(authBefore);
  });

  it("ignores a lone access token from a project .env file", async () => {
    await t.givenLoggedInWithProject(fixture("with-entities"));
    const jwt = makeJwt({ sub: "alice@example.com", exp: futureExp() });
    await writeFile(
      join(t.getTempDir(), "project", ".env"),
      `BASE44_ACCESS_TOKEN=${jwt}\n`,
    );

    let authHeader: string | undefined;
    t.api.mockRoute("PUT", `/api/apps/${APP_ID}/entity-schemas`, (req, res) => {
      authHeader = req.headers.authorization;
      res.status(200).json({ created: ["customer"], updated: [], deleted: [] });
    });

    const result = await t.run("entities", "push", "--yes");

    t.expectResult(result).toSucceed();
    expect(authHeader).toBe("Bearer test-access-token");
  });

  it("does not use an access token without sub or exp claims", async () => {
    await t.givenLoggedIn({ email: "real@example.com", name: "Real User" });
    t.givenEnv({ BASE44_ACCESS_TOKEN: makeJwt({ foo: "bar" }) });
    t.api.mockUserInfo({ email: "real@example.com", name: "Real User" });

    const result = await t.run("whoami");

    t.expectResult(result).toSucceed();
    t.expectResult(result).toContain("real@example.com");
    const auth = await t.readAuthFile();
    expect(auth?.email).toBe("real@example.com");
  });
});
