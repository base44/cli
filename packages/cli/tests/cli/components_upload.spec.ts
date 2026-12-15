import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { fixture, setupCLITests } from "./testkit/index.js";

const UPLOAD_PATH = "/api/workspace/my-components/upload";
const CARD = join(fixture("component"), "pricing-card.html");

describe("components upload command", () => {
  const t = setupCLITests();

  it("uploads the file into the chosen workspace and prints the component", async () => {
    await t.givenLoggedIn({ email: "test@example.com", name: "Test User" });
    let sent: { body: unknown; workspace?: string; idempotencyKey?: string } = {
      body: undefined,
    };
    t.api.mockRoute("POST", UPLOAD_PATH, (req, res) => {
      sent = {
        body: req.body,
        workspace: req.header("X-Active-Workspace-Id"),
        idempotencyKey: req.header("Idempotency-Key"),
      };
      res.status(200).json({
        id: "cmp_1",
        name: "Pricing card",
        description: "A plan card",
        source_file_url:
          "https://media.base44.com/components/cmp_1/source.html",
        preview_image_url: "",
        created_date: "2026-12-01T10:15:00Z",
      });
    });

    const result = await t.run(
      "components",
      "upload",
      CARD,
      "--name",
      "Pricing card",
      "--description",
      "A plan card",
      "--workspace",
      "ws-acme",
      "--json",
    );

    t.expectResult(result).toSucceed();
    expect(JSON.parse(result.stdout)).toEqual({
      id: "cmp_1",
      name: "Pricing card",
      description: "A plan card",
      sourceFileUrl: "https://media.base44.com/components/cmp_1/source.html",
    });
    expect(sent.body).toEqual({
      name: "Pricing card",
      html: expect.stringContaining('<section class="card">'),
      description: "A plan card",
    });
    expect(sent.workspace).toBe("ws-acme");
    expect(sent.idempotencyKey).toBeTruthy();
  });

  it("says when the name is already taken", async () => {
    await t.givenLoggedIn({ email: "test@example.com", name: "Test User" });
    t.api.mockRoute("POST", UPLOAD_PATH, (_req, res) => {
      res.status(409).json({
        error: {
          code: "component_name_exists",
          message: "A component named 'Pricing card' already exists.",
          details: {},
        },
      });
    });

    const result = await t.run(
      "components",
      "upload",
      CARD,
      "--name",
      "Pricing card",
    );

    t.expectResult(result).toFail();
    t.expectResult(result).toContain("Pick another --name");
  });

  it("refuses a file that isn't HTML before calling the server", async () => {
    await t.givenLoggedIn({ email: "test@example.com", name: "Test User" });

    const result = await t.run(
      "components",
      "upload",
      join(fixture("component"), "missing.txt"),
      "--name",
      "Card",
    );

    t.expectResult(result).toFail();
    t.expectResult(result).toContain(".html file");
  });
});
