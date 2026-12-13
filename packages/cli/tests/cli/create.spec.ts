import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { execa } from "execa";
import { describe, expect, it } from "vitest";
import { setupCLITests } from "./testkit/index.js";

describe("create command", () => {
  const t = setupCLITests();

  // ─── NON-INTERACTIVE MODE ─────────────────────────────────────

  it("fails when name and path are missing in non-interactive mode", async () => {
    await t.givenLoggedIn({ email: "test@example.com", name: "Test User" });
    t.api.mockCreateApp({ id: "app-123", name: "test" });

    const result = await t.run("create");

    t.expectResult(result).toFail();
    t.expectResult(result).toContain("required in non-interactive mode");
  });

  it("fails when --path is provided without name argument", async () => {
    await t.givenLoggedIn({ email: "test@example.com", name: "Test User" });

    const result = await t.run("create", "--path", "./my-project");

    t.expectResult(result).toFail();
    t.expectResult(result).toContain("--path requires a project name argument");
  });

  it("rejects explicit --app-id", async () => {
    await t.givenLoggedIn({ email: "test@example.com", name: "Test User" });

    const result = await t.run("create", "My App", "--app-id", "ignored-app");

    t.expectResult(result).toFail();
    t.expectResult(result).toContain(
      "base44 create cannot be used with --app-id or BASE44_APP_ID",
    );
  });

  it("rejects BASE44_APP_ID", async () => {
    await t.givenLoggedIn({ email: "test@example.com", name: "Test User" });
    t.givenEnv({ BASE44_APP_ID: "ambient-app-id" });

    const result = await t.run("create", "My App", "--no-skills");

    t.expectResult(result).toFail();
    t.expectResult(result).toContain(
      "base44 create cannot be used with --app-id or BASE44_APP_ID",
    );
  });

  it("creates project in non-interactive mode", async () => {
    await t.givenLoggedIn({ email: "test@example.com", name: "Test User" });
    t.api.mockCreateApp({ id: "new-project-id", name: "My New Project" });

    const projectPath = join(t.getTempDir(), "my-new-project");

    const result = await t.run(
      "create",
      "My New Project",
      "--path",
      projectPath,
      "--no-skills",
    );

    t.expectResult(result).toSucceed();
    t.expectResult(result).toContain("Project created successfully");
    t.expectResult(result).toContain("My New Project");
    t.expectResult(result).toContain("new-project-id");

    const config = await readFile(
      join(projectPath, "base44", "config.jsonc"),
      "utf-8",
    );
    expect(config).toContain('"visibility": "public"');
  });

  it("scaffolds the TanStack Start template by default", async () => {
    await t.givenLoggedIn({ email: "test@example.com", name: "Test User" });
    t.api.mockCreateApp({ id: "tanstack-app-id", name: "Tanstack App" });

    const projectPath = join(t.getTempDir(), "tanstack-app");

    const result = await t.run(
      "create",
      "Tanstack App",
      "--path",
      projectPath,
      "--no-skills",
    );

    t.expectResult(result).toSucceed();

    // Server code is server functions and server routes, not backend functions.
    const serverFns = await readFile(
      join(projectPath, "src", "lib", "server-fns.js"),
      "utf-8",
    );
    expect(serverFns).toContain("createServerFn");
    expect(serverFns).toContain("context.getBase44()");
    await expect(
      readFile(join(projectPath, "src", "routes", "api", "tasks.js"), "utf-8"),
    ).resolves.toContain("server:");
    expect(existsSync(join(projectPath, "base44", "functions"))).toBe(false);

    // The document title comes from the project name.
    const root = await readFile(
      join(projectPath, "src", "routes", "__root.jsx"),
      "utf-8",
    );
    expect(root).toContain('{ title: "Tanstack App" }');

    // The browser client keeps the editor-app convention.
    const client = await readFile(
      join(projectPath, "src", "api", "base44Client.js"),
      "utf-8",
    );
    expect(client).toContain('serverUrl: ""');
    expect(client).not.toContain("tanstack-app-id");

    const config = await readFile(
      join(projectPath, "base44", "config.jsonc"),
      "utf-8",
    );
    expect(config).toContain('"serveCommand": "npm run dev"');
    expect(config).not.toContain('"outputDirectory"');

    const appConfig = await readFile(
      join(projectPath, "base44", ".app.jsonc"),
      "utf-8",
    );
    expect(appConfig).toContain("tanstack-app-id");

    // Dotfiles npm would drop from the published package are rendered.
    const gitignore = await readFile(join(projectPath, ".gitignore"), "utf-8");
    expect(gitignore).toContain("src/routeTree.gen.ts");
  });

  it("starts the project as a git repository with the scaffold committed", async () => {
    await t.givenLoggedIn({ email: "test@example.com", name: "Test User" });
    t.api.mockCreateApp({ id: "git-app-id", name: "Git App" });

    const projectPath = join(t.getTempDir(), "git-app");

    const result = await t.run(
      "create",
      "Git App",
      "--path",
      projectPath,
      "--no-skills",
    );

    t.expectResult(result).toSucceed();
    const { stdout: tracked } = await execa("git", ["ls-files"], {
      cwd: projectPath,
    });
    expect(tracked).toContain("src/routes/index.jsx");
    expect(tracked).toContain("package-lock.json");
    // The local app link is per-developer and never committed.
    expect(tracked).not.toContain(".app.jsonc");
    const { stdout: status } = await execa("git", ["status", "--porcelain"], {
      cwd: projectPath,
    });
    expect(status).toBe("");
  });

  it("accepts the retired backend-and-client template id", async () => {
    await t.givenLoggedIn({ email: "test@example.com", name: "Test User" });
    t.api.mockCreateApp({ id: "alias-app-id", name: "Alias App" });

    const projectPath = join(t.getTempDir(), "alias-app");

    const result = await t.run(
      "create",
      "Alias App",
      "--path",
      projectPath,
      "--template",
      "backend-and-client",
      "--no-skills",
    );

    t.expectResult(result).toSucceed();
    expect(existsSync(join(projectPath, "src", "lib", "server-fns.js"))).toBe(
      true,
    );
  });

  it("infers path from name when --path is not provided", async () => {
    await t.givenLoggedIn({ email: "test@example.com", name: "Test User" });
    t.api.mockCreateApp({ id: "inferred-path-id", name: "My App" });

    const result = await t.run("create", "My App", "--no-skills");

    t.expectResult(result).toSucceed();
    t.expectResult(result).toContain("Creating a new project at");
    t.expectResult(result).toContain("Project created successfully");
  });

  it("creates project with custom template", async () => {
    await t.givenLoggedIn({ email: "test@example.com", name: "Test User" });
    t.api.mockCreateApp({
      id: "templated-project-id",
      name: "Templated Project",
    });

    const projectPath = join(t.getTempDir(), "templated-project");

    const result = await t.run(
      "create",
      "Templated Project",
      "--path",
      projectPath,
      "--template",
      "backend-only",
      "--no-skills",
    );

    t.expectResult(result).toSucceed();
    t.expectResult(result).toContain("Project created successfully");
  });

  // ─── WORKSPACE TARGETING ──────────────────────────────────────

  it("creates the app in the workspace passed via --workspace", async () => {
    await t.givenLoggedIn({ email: "test@example.com", name: "Test User" });
    t.api.mockListWorkspaces([
      { id: "ws-personal", name: "Personal", user_role: "owner" },
      { id: "ws-acme", name: "Acme Inc", user_role: "admin" },
    ]);
    // Reflect the received organization_id back in the created app id so the
    // test can prove it was forwarded in the POST body.
    t.api.mockRoute("POST", "/api/apps", (req, res) => {
      res.status(200).json({
        id: `app-in-${req.body.organization_id ?? "personal"}`,
        name: req.body.name,
      });
    });

    const projectPath = join(t.getTempDir(), "ws-app");
    const result = await t.run(
      "create",
      "WS App",
      "--path",
      projectPath,
      "--workspace",
      "ws-acme",
      "--no-skills",
    );

    t.expectResult(result).toSucceed();
    t.expectResult(result).toContain("app-in-ws-acme");
  });
});
