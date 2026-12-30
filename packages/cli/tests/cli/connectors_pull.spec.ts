import { describe, expect, it } from "vitest";
import { fixture, setupCLITests } from "./testkit/index.js";

describe("connectors pull command", () => {
  const t = setupCLITests();

  it("syncs when remote has no connectors", async () => {
    await t.givenLoggedInWithProject(fixture("basic"));
    t.api.mockConnectorsList({ integrations: [] });
    t.api.mockStripeStatus({ stripe_mode: null });

    const result = await t.run("connectors", "pull");

    t.expectResult(result).toSucceed();
    t.expectResult(result).toContain("All connectors are already up to date");
  });

  it("fails when not in a project directory", async () => {
    await t.givenLoggedIn({ email: "test@example.com", name: "Test User" });

    const result = await t.run("connectors", "pull");

    t.expectResult(result).toFail();
    t.expectResult(result).toContain("No Base44 app ID found");
  });

  it("pulls without a project using --app-id", async () => {
    await t.givenLoggedIn({ email: "test@example.com", name: "Test User" });
    t.api.mockConnectorsList({
      integrations: [
        { integration_type: "slack", status: "active", scopes: ["chat:write"] },
      ],
    });
    t.api.mockStripeStatus({ stripe_mode: null });

    const result = await t.run("connectors", "pull", "--app-id", "test-app-id");

    t.expectResult(result).toSucceed();
    t.expectResult(result).toContain("Written: slack");
  });

  it("pulls connectors successfully", async () => {
    await t.givenLoggedInWithProject(fixture("basic"));
    t.api.mockConnectorsList({
      integrations: [
        {
          integration_type: "gmail",
          status: "active",
          scopes: ["https://mail.google.com/"],
          user_email: "test@example.com",
        },
        {
          integration_type: "slack",
          status: "active",
          scopes: ["chat:write"],
        },
      ],
    });
    t.api.mockStripeStatus({ stripe_mode: null });

    const result = await t.run("connectors", "pull");

    t.expectResult(result).toSucceed();
    t.expectResult(result).toContain("Connectors fetched successfully");
    t.expectResult(result).toContain("Connector files synced successfully");
    t.expectResult(result).toContain("Pulled 2 connectors");
  });

  it("fails when API returns error", async () => {
    await t.givenLoggedInWithProject(fixture("basic"));
    t.api.mockConnectorsListError({
      status: 500,
      body: { error: "Server error" },
    });

    const result = await t.run("connectors", "pull");

    t.expectResult(result).toFail();
  });

  it("pulls Stripe connector when Stripe is installed remotely", async () => {
    await t.givenLoggedInWithProject(fixture("basic"));
    t.api.mockConnectorsList({
      integrations: [
        {
          integration_type: "slack",
          status: "active",
          scopes: ["chat:write"],
        },
      ],
    });
    t.api.mockStripeStatus({ stripe_mode: "sandbox" });

    const result = await t.run("connectors", "pull");

    t.expectResult(result).toSucceed();
    t.expectResult(result).toContain("Written: slack, stripe");
    t.expectResult(result).toContain("Pulled 2 connectors");
  });

  it("pulls connectors whose account metadata is null", async () => {
    // Older connectors (e.g. a Wix connector created before the server stored
    // account identifiers) come back with `user_email: null`.
    await t.givenLoggedInWithProject(fixture("basic"));
    t.api.mockConnectorsList({
      integrations: [
        {
          integration_type: "wix",
          status: "active",
          scopes: [],
          user_email: null,
        },
      ],
    });
    t.api.mockStripeStatus({ stripe_mode: null });

    const result = await t.run("connectors", "pull");

    t.expectResult(result).toSucceed();
    t.expectResult(result).toContain("Written: wix");
    const written = await t.readProjectFile("base44/connectors/wix.jsonc");
    expect(written).not.toContain("null");
  });
});
