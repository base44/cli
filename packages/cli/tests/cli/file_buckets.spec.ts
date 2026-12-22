import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type express from "express";
import JSON5 from "json5";
import { describe, expect, it } from "vitest";
import { fixture, setupCLITests } from "./testkit/index.js";

/**
 * The contract (base44-dev/apper#58824): `GET/PUT/DELETE
 * /api/apps/{app_id}/storage/buckets[/{name}]`, file text sent and received as
 * written, errors as `{"error": {"code", "message", "details"}}`.
 */
describe("file buckets: deploy, push and pull", () => {
  const t = setupCLITests();

  const contractsSource = () =>
    readFile(
      join(
        fixture("with-file-buckets"),
        "base44",
        "file-buckets",
        "Contracts.jsonc",
      ),
      "utf-8",
    );

  interface Captured {
    method: string;
    path: string;
    query: Record<string, unknown>;
    body: unknown;
  }

  /**
   * Serve the bucket endpoints from `remote` (name → content), recording every
   * request. `put` may answer instead of the default 200.
   */
  function serveBuckets(
    remote: Record<string, string>,
    options: {
      put?: (req: express.Request, res: express.Response) => boolean;
      list?: (req: express.Request, res: express.Response) => boolean;
    } = {},
  ): Captured[] {
    const captured: Captured[] = [];
    const base = `/api/apps/${t.api.appId}/storage/buckets`;
    const record = (req: express.Request) =>
      captured.push({
        method: req.method,
        path: req.path,
        query: { ...req.query },
        body: req.body,
      });

    t.api.mockRoute("GET", base, (req, res) => {
      record(req);
      if (options.list?.(req, res)) return;
      res.status(200).json({
        items: Object.entries(remote)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([name, content]) => ({ name, content })),
        next_cursor: null,
      });
    });
    t.api.mockRoute("PUT", `${base}/:name`, (req, res) => {
      record(req);
      if (options.put?.(req, res)) return;
      res
        .status(200)
        .json({ name: req.params.name, content: req.body.content });
    });
    t.api.mockRoute("DELETE", `${base}/:name`, (req, res) => {
      record(req);
      res.status(200).json({ name: req.params.name, deleted: true });
    });
    return captured;
  }

  function mockConnectorsNone() {
    t.api.mockConnectorsList({ integrations: [] });
    t.api.mockStripeStatus({ stripe_mode: null });
  }

  const errorBody = (code: string, message: string, details = {}) => ({
    error: { code, message, details },
  });

  describe("base44 deploy", () => {
    it("sends each bucket file's text exactly as written, comments included", async () => {
      t.givenEnv({ BASE44_FILE_BUCKETS: "1" });
      await t.givenLoggedInWithProject(fixture("with-file-buckets"));
      const captured = serveBuckets({});
      mockConnectorsNone();

      const result = await t.run("deploy", "-y");

      t.expectResult(result).toSucceed();
      t.expectResult(result).toContain("1 file bucket");
      t.expectResult(result).toContain(
        "File buckets saved: Contracts (created)",
      );
      t.expectResult(result).toNotContain("cannot push file buckets");
      const puts = captured.filter((r) => r.method === "PUT");
      expect(puts).toEqual([
        {
          method: "PUT",
          path: `/api/apps/${t.api.appId}/storage/buckets/Contracts`,
          query: {},
          body: { content: await contractsSource() },
        },
      ]);
      expect(captured[0]).toMatchObject({
        method: "GET",
        query: { limit: "100" },
      });
    });

    it("skips unchanged buckets and deletes ones the project no longer has", async () => {
      t.givenEnv({ BASE44_FILE_BUCKETS: "1" });
      await t.givenLoggedInWithProject(fixture("with-file-buckets"));
      const captured = serveBuckets({
        Contracts: await contractsSource(),
        Retired: '{ "name": "Retired" }',
      });
      mockConnectorsNone();

      const result = await t.run("deploy", "-y");

      t.expectResult(result).toSucceed();
      t.expectResult(result).toContain("File buckets deleted: Retired");
      expect(captured.filter((r) => r.method === "PUT")).toEqual([]);
      expect(
        captured.filter((r) => r.method === "DELETE").map((r) => r.path),
      ).toEqual([`/api/apps/${t.api.appId}/storage/buckets/Retired`]);
    });

    it("never deletes remote buckets when the project has no file-buckets folder", async () => {
      t.givenEnv({ BASE44_FILE_BUCKETS: "1" });
      await t.givenLoggedInWithProject(fixture("with-entities"));
      t.api.mockEntitiesPush({ created: ["Task"], updated: [], deleted: [] });
      const captured = serveBuckets({ Receipts: '{ "name": "Receipts" }' });
      mockConnectorsNone();

      const result = await t.run("deploy", "-y");

      t.expectResult(result).toSucceed();
      expect(captured).toEqual([]);
    });

    it("sends no bucket request with the gate off, and does not read the bucket files", async () => {
      await t.givenLoggedInWithProject(fixture("with-file-buckets"));
      const captured = serveBuckets({ Old: '{ "name": "Old" }' });
      mockConnectorsNone();

      const result = await t.run("deploy", "-y");

      t.expectResult(result).toSucceed();
      t.expectResult(result).toNotContain("file bucket");
      t.expectResult(result).toContain("No resources found to deploy");
      expect(captured).toEqual([]);
    });

    it("explains an app without file buckets instead of crashing", async () => {
      t.givenEnv({ BASE44_FILE_BUCKETS: "1" });
      await t.givenLoggedInWithProject(fixture("with-file-buckets"));
      serveBuckets(
        {},
        {
          list: (_req, res) => {
            res
              .status(403)
              .json(
                errorBody(
                  "file_buckets_not_enabled",
                  "This app does not have file buckets.",
                ),
              );
            return true;
          },
        },
      );

      const result = await t.run("deploy", "-y");

      t.expectResult(result).toFail();
      t.expectResult(result).toContain(
        "File buckets are not enabled for this app: This app does not have file buckets.",
      );
      t.expectResult(result).toNotContain('"code"');
    });

    it("names the refused file and gives the platform's message verbatim", async () => {
      t.givenEnv({ BASE44_FILE_BUCKETS: "1" });
      await t.givenLoggedInWithProject(fixture("with-file-buckets"));
      const message =
        'rls.read: unknown operator "$near"; use one of $eq, $ne, $in, $nin';
      serveBuckets(
        {},
        {
          put: (_req, res) => {
            res
              .status(422)
              .json(
                errorBody("invalid_bucket_file", message, { field: "content" }),
              );
            return true;
          },
        },
      );

      const result = await t.run("deploy", "-y");

      t.expectResult(result).toFail();
      t.expectResult(result).toContain(
        join("base44", "file-buckets", "Contracts.jsonc"),
      );
      t.expectResult(result).toContain(message);
    });

    it("sends the same request again when the bucket was not saved", async () => {
      t.givenEnv({ BASE44_FILE_BUCKETS: "1" });
      await t.givenLoggedInWithProject(fixture("with-file-buckets"));
      let attempts = 0;
      const captured = serveBuckets(
        {},
        {
          put: (_req, res) => {
            attempts++;
            if (attempts > 1) return false;
            res
              .status(503)
              .json(
                errorBody(
                  "file_bucket_not_saved",
                  "The file was committed but the bucket was not saved.",
                ),
              );
            return true;
          },
        },
      );
      mockConnectorsNone();

      const result = await t.run("deploy", "-y");

      t.expectResult(result).toSucceed();
      const puts = captured.filter((r) => r.method === "PUT");
      expect(puts).toHaveLength(2);
      expect(puts[1].body).toEqual(puts[0].body);
    });
  });

  describe("base44 file-buckets push", () => {
    it("reports what it changed as JSON under --json", async () => {
      t.givenEnv({ BASE44_FILE_BUCKETS: "1" });
      await t.givenLoggedInWithProject(fixture("with-file-buckets"));
      serveBuckets({ Contracts: "{}", Old: '{ "name": "Old" }' });

      const result = await t.run("--json", "file-buckets", "push", "-y");

      t.expectResult(result).toSucceed();
      expect(JSON.parse(result.stdout)).toEqual({
        created: [],
        updated: ["Contracts"],
        deleted: ["Old"],
      });
    });
  });

  it("keeps local comments and skips a push when the store formats the same rules", async () => {
    t.givenEnv({ BASE44_FILE_BUCKETS: "1" });
    await t.givenLoggedInWithProject(fixture("with-file-buckets"));
    const local = await contractsSource();
    const { name, rls } = JSON5.parse(local);
    const captured = serveBuckets({
      Contracts: JSON.stringify({ rls, name }, null, 2),
    });

    const push = await t.run("file-buckets", "push", "-y");
    const pull = await t.run("file-buckets", "pull");

    t.expectResult(push).toSucceed();
    t.expectResult(pull).toSucceed();
    expect(captured.map((request) => request.method)).toEqual(["GET", "GET"]);
    expect(await t.readProjectFile("base44/file-buckets/Contracts.jsonc")).toBe(
      local,
    );
  });

  describe("base44 file-buckets pull", () => {
    it("pages through every bucket and writes each one's content as received", async () => {
      t.givenEnv({ BASE44_FILE_BUCKETS: "1" });
      await t.givenLoggedInWithProject(fixture("with-file-buckets"));
      const receipts =
        '// Kept as stored\n{\n  "name": "Receipts",\n  "rls": { "read": {} },\n}\n';
      const archive = '{ "name": "Archive" }';
      const captured = serveBuckets(
        {},
        {
          list: (req, res) => {
            if (req.query.cursor === "page-2") {
              res.status(200).json({
                items: [{ name: "Receipts", content: receipts }],
                next_cursor: null,
              });
            } else {
              res.status(200).json({
                items: [{ name: "Archive", content: archive }],
                next_cursor: "page-2",
              });
            }
            return true;
          },
        },
      );

      const result = await t.run("file-buckets", "pull");

      t.expectResult(result).toSucceed();
      t.expectResult(result).toContain("Pulled 2 file buckets");
      expect(captured.map((r) => r.query)).toEqual([
        { limit: "100" },
        { limit: "100", cursor: "page-2" },
      ]);
      expect(
        await t.readProjectFile("base44/file-buckets/Receipts.jsonc"),
      ).toBe(receipts);
      expect(await t.readProjectFile("base44/file-buckets/Archive.jsonc")).toBe(
        archive,
      );
      // Mirrored, like agent skills: the app has no Contracts bucket.
      expect(await t.fileExists("base44/file-buckets/Contracts.jsonc")).toBe(
        false,
      );
    });

    it("emits what it wrote as JSON under --json", async () => {
      t.givenEnv({ BASE44_FILE_BUCKETS: "1" });
      await t.givenLoggedInWithProject(fixture("with-file-buckets"));
      serveBuckets({ Contracts: await contractsSource() });

      const result = await t.run("--json", "file-buckets", "pull");

      t.expectResult(result).toSucceed();
      expect(JSON.parse(result.stdout)).toMatchObject({
        pulled: 1,
        written: [],
        deleted: [],
      });
    });

    it("explains an app without file buckets", async () => {
      t.givenEnv({ BASE44_FILE_BUCKETS: "1" });
      await t.givenLoggedInWithProject(fixture("with-file-buckets"));
      t.api.mockRoute(
        "GET",
        `/api/apps/${t.api.appId}/storage/buckets`,
        (_req, res) => {
          res
            .status(403)
            .json(errorBody("file_buckets_not_enabled", "Not on this app."));
        },
      );

      const result = await t.run("file-buckets", "pull");

      t.expectResult(result).toFail();
      t.expectResult(result).toContain(
        "File buckets are not enabled for this app: Not on this app.",
      );
      expect(await t.fileExists("base44/file-buckets/Contracts.jsonc")).toBe(
        true,
      );
    });

    it("is not a command while the gate is off", async () => {
      await t.givenLoggedInWithProject(fixture("with-file-buckets"));
      const captured = serveBuckets({});

      const result = await t.run("file-buckets", "pull");

      t.expectResult(result).toFail();
      t.expectResult(result).toContain("unknown command");
      expect(captured).toEqual([]);
    });
  });
});
