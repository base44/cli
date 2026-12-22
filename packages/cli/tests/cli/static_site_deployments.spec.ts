import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { fixture, setupCLITests } from "./testkit/index.js";

/** The commit the fixture "build" came from. */
const GIT_HASH = "0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c";
const DEPLOYMENT_ID = "test-app-git-0f1e2d3c4b5a";
/** The upload session the server opens for one deploy attempt. */
const SESSION_ID = "3f9a1c07b8e44d2f";

/** Server-side content types differ from the CLI's own mapping on purpose —
 * the tests prove the signed value wins. */
const SIGNED_CONTENT_TYPES: Record<string, string> = {
  "/main.js": "application/javascript",
  "/styles.css": "text/css",
  "/index.html": "text/html",
};

/** Byte counts the server signs into the URLs (from the real fixture files). */
const FIXTURE_SIZES: Record<string, number> = Object.fromEntries(
  ["/main.js", "/styles.css", "/index.html"].map((path) => [
    path,
    readFileSync(join(fixture("with-site"), "site-output", path.slice(1)))
      .length,
  ]),
);

interface CreateBody {
  git_hash: string;
  config?: { main?: string; compatibility_flags?: string[] };
  asset_manifest: Record<string, { hash: string; size: number }>;
  overwrite?: boolean;
}

describe("site deploy command (static site through the deployments API)", () => {
  const t = setupCLITests();

  /** The s3 create arm: presigned PUT targets for the requested paths. */
  function mockStaticCreate(uploadPaths: string[], indexHtmlStaged = false) {
    t.api.mockDeploymentCreate({
      deployment_id: DEPLOYMENT_ID,
      session_id: SESSION_ID,
      ...(indexHtmlStaged ? { index_html_staged: true } : {}),
      asset_uploads:
        uploadPaths.length === 0
          ? null
          : {
              type: "s3" as const,
              uploads: uploadPaths.map((path) => ({
                path,
                // Deliberately not what the CLI would derive: the signed value wins.
                content_type: `${SIGNED_CONTENT_TYPES[path]}; charset=utf-8`,
                content_length: FIXTURE_SIZES[path],
                url: `${t.api.baseUrl}/presigned${path}`,
              })),
            },
    });
    for (const path of uploadPaths) {
      t.api.mockPresignedUpload(path);
    }
  }

  async function readSiteFile(name: string): Promise<Buffer> {
    return await readFile(join(fixture("with-site"), "site-output", name));
  }

  it("deploys the site output through the deployments API when gated on", async () => {
    await t.givenLoggedInWithProject(fixture("with-site"));
    mockStaticCreate(["/main.js", "/styles.css"]);
    t.api.mockDeploymentFinalize({ deployment_id: DEPLOYMENT_ID });

    const result = await t.run("site", "deploy", "-y", "--git-hash", GIT_HASH);

    t.expectResult(result).toSucceed();
    t.expectResult(result).toContain("Found 3 static assets (2 new)");
    t.expectResult(result).toContain("Site deployed");
    t.expectResult(result).toContain(`Deployment ${DEPLOYMENT_ID}`);

    expect(t.api.deploymentCreateRequests).toHaveLength(1);
    const body = t.api.deploymentCreateRequests[0] as CreateBody;
    expect(body.git_hash).toBe(GIT_HASH);
    expect(body).not.toHaveProperty("config");
    expect(body).not.toHaveProperty("overwrite");
    expect(Object.keys(body.asset_manifest).sort()).toEqual([
      "/index.html",
      "/main.js",
      "/styles.css",
    ]);

    expect(t.api.presignedUploadRequests).toHaveLength(2);
    const byPath = new Map(
      t.api.presignedUploadRequests.map((r) => [r.path, r]),
    );
    const mainJs = byPath.get("/main.js");
    expect(mainJs?.data.equals(await readSiteFile("main.js"))).toBe(true);
    expect(mainJs?.contentType).toBe("application/javascript; charset=utf-8");
    expect(mainJs?.authorization).toBeUndefined();
    const styles = byPath.get("/styles.css");
    expect(styles?.data.equals(await readSiteFile("styles.css"))).toBe(true);
    expect(styles?.contentType).toBe("text/css; charset=utf-8");
    expect(styles?.authorization).toBeUndefined();

    expect(t.api.finalizeRequests).toHaveLength(1);
    // Finalize resolves this attempt's session, not the commit-derived one a
    // concurrent deploy of the same commit shares.
    expect(t.api.finalizeQueries[0]).toEqual({ session_id: SESSION_ID });
    const fields = t.api.finalizeRequests[0];
    expect(fields.map((f) => f.name)).toEqual(["index.html"]);
    expect(fields[0].data.equals(await readSiteFile("index.html"))).toBe(true);
    // Bun's compiled binary normalizes Blob types to include the charset.
    expect(fields[0].contentType).toMatch(/^text\/html(;\s*charset=utf-8)?$/i);
  });

  it("sends no PUTs and still finalizes when every asset is already stored", async () => {
    await t.givenLoggedInWithProject(fixture("with-site"));
    mockStaticCreate([]);
    t.api.mockDeploymentFinalize({ deployment_id: DEPLOYMENT_ID });

    const result = await t.run("site", "deploy", "-y", "--git-hash", GIT_HASH);

    t.expectResult(result).toSucceed();
    t.expectResult(result).toContain("Found 3 static assets (0 new)");
    expect(t.api.presignedUploadRequests).toHaveLength(0);
    expect(t.api.finalizeRequests).toHaveLength(1);
    expect(t.api.finalizeRequests[0].map((f) => f.name)).toEqual([
      "index.html",
    ]);
  });

  it("emits a single JSON document with --json", async () => {
    await t.givenLoggedInWithProject(fixture("with-site"));
    mockStaticCreate(["/main.js", "/styles.css"]);
    t.api.mockDeploymentFinalize({ deployment_id: DEPLOYMENT_ID });

    const result = await t.run(
      "site",
      "deploy",
      "-y",
      "--git-hash",
      GIT_HASH,
      "--json",
    );

    t.expectResult(result).toSucceed();
    expect(JSON.parse(result.stdout)).toEqual({
      deploymentId: DEPLOYMENT_ID,
      gitHash: GIT_HASH,
      published: false,
    });
  });

  it("deploys past an entity file the CLI would reject", async () => {
    // A site deploy reads no entity files, so one it can't parse is unrelated —
    // builder-managed entity schemas failed every publish through this path.
    await t.givenLoggedInWithProject(fixture("with-site"));
    const entitiesDir = join(t.getTempDir(), "project", "base44", "entities");
    await mkdir(entitiesDir, { recursive: true });
    await writeFile(
      join(entitiesDir, "Broken.jsonc"),
      JSON.stringify({ name: "Broken", rls: { create: "nonsense" } }),
    );
    mockStaticCreate(["/main.js", "/styles.css"]);
    t.api.mockDeploymentFinalize({ deployment_id: DEPLOYMENT_ID });

    const result = await t.run("site", "deploy", "-y", "--git-hash", GIT_HASH);

    t.expectResult(result).toSucceed();
    expect(t.api.finalizeRequests).toHaveLength(1);
  });

  it("reports the rejected status in the --json error envelope", async () => {
    await t.givenLoggedInWithProject(fixture("with-site"));
    t.api.mockError("post", "/api/apps/test-app-id/deployments", {
      status: 401,
      body: { message: "API key is not valid" },
    });

    const result = await t.run(
      "site",
      "deploy",
      "-y",
      "--git-hash",
      GIT_HASH,
      "--json",
    );

    t.expectResult(result).toFail();
    // A caller reading only `error` can't tell a rejected key from a 500.
    expect(JSON.parse(result.stdout)).toMatchObject({
      code: "API_ERROR",
      statusCode: 401,
    });
  });

  it("refuses a commit that already has a different build and says how to replace it", async () => {
    await t.givenLoggedInWithProject(fixture("with-site"));
    t.api.mockError("post", "/api/apps/test-app-id/deployments", {
      status: 409,
      body: {
        error: {
          code: "deployment_already_exists",
          message: "This commit already has a different build.",
          details: { git_hash: GIT_HASH },
        },
      },
    });

    const result = await t.run(
      "site",
      "deploy",
      "-y",
      "--git-hash",
      GIT_HASH,
      "--json",
    );

    t.expectResult(result).toFail();
    const envelope = JSON.parse(result.stdout);
    expect(envelope.code).toBe("DEPLOYMENT_EXISTS");
    expect(envelope.hints[0].message).toContain("--overwrite");
    expect(t.api.finalizeRequests).toHaveLength(0);
  });

  it("asks the server to replace the commit's build with --overwrite", async () => {
    await t.givenLoggedInWithProject(fixture("with-site"));
    mockStaticCreate(["/main.js", "/styles.css"]);
    t.api.mockDeploymentFinalize({ deployment_id: DEPLOYMENT_ID });

    const result = await t.run(
      "site",
      "deploy",
      "-y",
      "--git-hash",
      GIT_HASH,
      "--overwrite",
    );

    t.expectResult(result).toSucceed();
    const body = t.api.deploymentCreateRequests[0] as CreateBody;
    expect(body.overwrite).toBe(true);
  });

  it("requires --git-hash for a worker build", async () => {
    // A static build keeps the archive upload; a worker build has no archive form.
    await t.givenLoggedInWithProject(fixture("fullstack-project"));

    const result = await t.run("site", "deploy", "-y");

    t.expectResult(result).toFail();
    t.expectResult(result).toContain("--git-hash");
    expect(t.api.deploymentCreateRequests).toHaveLength(0);
  });

  it("rejects a --git-hash that is not a commit hash", async () => {
    await t.givenLoggedInWithProject(fixture("with-site"));

    const result = await t.run("site", "deploy", "-y", "--git-hash", "nope");

    t.expectResult(result).toFail();
    t.expectResult(result).toContain("Expected a git commit hash");
    expect(t.api.deploymentCreateRequests).toHaveLength(0);
  });

  it("uploads every asset under a --concurrency override", async () => {
    await t.givenLoggedInWithProject(fixture("with-site"));
    mockStaticCreate(["/main.js", "/styles.css"]);
    t.api.mockDeploymentFinalize({ deployment_id: DEPLOYMENT_ID });

    const result = await t.run(
      "site",
      "deploy",
      "-y",
      "--git-hash",
      GIT_HASH,
      "--concurrency",
      "1",
    );

    t.expectResult(result).toSucceed();
    expect(t.api.presignedUploadRequests).toHaveLength(2);
  });

  it("rejects a --concurrency outside the allowed range", async () => {
    await t.givenLoggedInWithProject(fixture("with-site"));

    const zero = await t.run("site", "deploy", "-y", "--concurrency", "0");
    const huge = await t.run("site", "deploy", "-y", "--concurrency", "999");

    t.expectResult(zero).toFail();
    t.expectResult(zero).toContain("between 1 and 50");
    t.expectResult(huge).toFail();
    t.expectResult(huge).toContain("between 1 and 50");
  });

  it("prefers a full-stack artifact over the static lane (cf arm)", async () => {
    await t.givenLoggedInWithProject(fixture("fullstack-project"));
    t.api.mockDeploymentCreate({
      deployment_id: DEPLOYMENT_ID,
      session_id: SESSION_ID,
      asset_uploads: null,
    });
    t.api.mockDeploymentFinalize({ deployment_id: DEPLOYMENT_ID });

    const result = await t.run("site", "deploy", "-y", "--git-hash", GIT_HASH);

    t.expectResult(result).toSucceed();
    t.expectResult(result).toContain("Site deployed");
    const body = t.api.deploymentCreateRequests[0] as CreateBody;
    expect(body.config?.main).toBe("index.js");
    expect(body.config?.compatibility_flags).toEqual(["nodejs_compat"]);
    expect(t.api.presignedUploadRequests).toHaveLength(0);
  });
});

describe("site deploy — index.html staged through the presigned PUTs", () => {
  const t = setupCLITests();

  async function readSiteFile(name: string): Promise<Buffer> {
    return await readFile(join(fixture("with-site"), "site-output", name));
  }

  function mockStagedCreate(uploadPaths: string[]) {
    t.api.mockDeploymentCreate({
      deployment_id: DEPLOYMENT_ID,
      session_id: SESSION_ID,
      index_html_staged: true,
      asset_uploads: {
        type: "s3" as const,
        uploads: uploadPaths.map((path) => ({
          path,
          content_type: `${SIGNED_CONTENT_TYPES[path]}; charset=utf-8`,
          content_length: FIXTURE_SIZES[path],
          url: `${t.api.baseUrl}/presigned${path}`,
        })),
      },
    });
    for (const path of uploadPaths) {
      t.api.mockPresignedUpload(path);
    }
  }

  it("PUTs index.html with the other assets and finalizes with an empty form", async () => {
    await t.givenLoggedInWithProject(fixture("with-site"));
    t.givenEnv({ BASE44_DEPLOYMENTS_API: "1" });
    mockStagedCreate(["/index.html", "/main.js", "/styles.css"]);
    t.api.mockDeploymentFinalize({ deployment_id: DEPLOYMENT_ID });

    const result = await t.run("site", "deploy", "-y", "--git-hash", GIT_HASH);

    t.expectResult(result).toSucceed();

    // The entry point goes up the same way as every other asset — the server
    // signed it to a staging key, so nothing here has to know that.
    const byPath = new Map(
      t.api.presignedUploadRequests.map((r) => [r.path, r]),
    );
    const index = byPath.get("/index.html");
    expect(index?.data.equals(await readSiteFile("index.html"))).toBe(true);
    expect(index?.authorization).toBeUndefined();

    // The point of the change: no user-authored HTML in a request body of ours.
    expect(t.api.finalizeRequests).toHaveLength(1);
    expect(t.api.finalizeRequests[0]).toEqual([]);
    expect(t.api.finalizeQueries[0]).toEqual({ session_id: SESSION_ID });
  });
});

describe("site deploy, for a build with private source maps", () => {
  const t = setupCLITests();

  const MAP = '{"version":3,"sources":["src/main.ts"],"mappings":"AAAA"}';
  const MANIFEST = {
    version: 1,
    maps: [{ file: "main.js.map", bundle: "main.js" }],
  };

  /** Where `@base44/vite-plugin` leaves them: beside the output, never in it. */
  const sourceMapsDir = () =>
    join(t.getTempDir(), "project", ".base44", "source-maps");

  const givenSourceMaps = async (
    manifest: unknown,
    files: Record<string, string> = { "main.js.map": MAP },
  ) => {
    const dir = sourceMapsDir();
    await mkdir(dir, { recursive: true });
    for (const [file, content] of Object.entries(files)) {
      await mkdir(join(dir, file, ".."), { recursive: true });
      await writeFile(join(dir, file), content);
    }
    await writeFile(join(dir, "manifest.json"), JSON.stringify(manifest));
  };

  const sha256 = (content: string) => createHash("sha256").update(content);

  /** Nothing owed but the maps, so every PUT a test sees is a map's. */
  const mockCreate = (options: { leaveOutSourceMaps?: string[] } = {}) =>
    t.api
      .mockDeploymentCreateSigningSourceMaps(
        { deployment_id: DEPLOYMENT_ID, session_id: SESSION_ID },
        options,
      )
      .mockDeploymentFinalize({ deployment_id: DEPLOYMENT_ID });

  it("declares each map on create and PUTs it with the signed headers before finalize", async () => {
    await t.givenLoggedInWithProject(fixture("with-site"));
    await givenSourceMaps(MANIFEST);
    mockCreate();
    t.api.mockPresignedUpload("/source-maps/main.js");

    const result = await t.run("site", "deploy", "-y", "--git-hash", GIT_HASH);

    t.expectResult(result).toSucceed();
    const body = t.api.deploymentCreateRequests[0] as CreateBody & {
      source_maps?: unknown;
    };
    expect(body.source_maps).toEqual([
      {
        bundle: "main.js",
        size: MAP.length,
        digest: `sha256:${sha256(MAP).digest("hex")}`,
      },
    ]);
    // A map is never an asset.
    expect(Object.keys(body.asset_manifest).sort()).toEqual([
      "/index.html",
      "/main.js",
      "/styles.css",
    ]);

    expect(t.api.presignedUploadRequests).toHaveLength(1);
    const [put] = t.api.presignedUploadRequests;
    expect(put.path).toBe("/source-maps/main.js");
    expect(put.data.toString()).toBe(MAP);
    // Echoed exactly as the server signed them, never derived.
    expect(put.contentType).toBe("application/x-base44-source-map");
    expect(put.contentLength).toBe(String(MAP.length));
    expect(put.checksumSha256).toBe(sha256(MAP).digest("base64"));
    expect(put.authorization).toBeUndefined();
    expect(t.api.finalizeRequests).toHaveLength(1);
  });

  it("skips a map the server signed no upload for, and says so", async () => {
    await t.givenLoggedInWithProject(fixture("with-site"));
    await givenSourceMaps(
      {
        version: 1,
        maps: [
          ...MANIFEST.maps,
          { file: "styles.css.map", bundle: "styles.css" },
        ],
      },
      { "main.js.map": MAP, "styles.css.map": MAP },
    );
    mockCreate({ leaveOutSourceMaps: ["styles.css"] });
    t.api.mockPresignedUpload("/source-maps/main.js");

    const result = await t.run("site", "deploy", "-y", "--git-hash", GIT_HASH);

    t.expectResult(result).toSucceed();
    t.expectResult(result).toContain("1 of 2 source maps were not accepted");
    expect(t.api.presignedUploadRequests.map((r) => r.path)).toEqual([
      "/source-maps/main.js",
    ]);
    expect(t.api.finalizeRequests).toHaveLength(1);
  });

  it("says no more than it knows when the server signs no map at all", async () => {
    // An unchanged redeploy whose maps are stored, and an older server, both
    // answer this way: neither is a refusal worth claiming.
    await t.givenLoggedInWithProject(fixture("with-site"));
    await givenSourceMaps(MANIFEST);
    mockCreate({ leaveOutSourceMaps: ["main.js"] });

    const result = await t.run("site", "deploy", "-y", "--git-hash", GIT_HASH);

    t.expectResult(result).toSucceed();
    t.expectResult(result).toContain(
      "The server took no uploads for this build's 1 source maps",
    );
    t.expectResult(result).toNotContain("not accepted");
    expect(t.api.presignedUploadRequests).toHaveLength(0);
    expect(t.api.finalizeRequests).toHaveLength(1);
  });

  it("warns and still finalizes when a map fails to upload", async () => {
    await t.givenLoggedInWithProject(fixture("with-site"));
    await givenSourceMaps(MANIFEST);
    t.api.mockError("put", "/presigned/source-maps/main.js", {
      status: 403,
      body: { message: "Request has expired" },
    });
    mockCreate();

    const result = await t.run(
      "site",
      "deploy",
      "-y",
      "--git-hash",
      GIT_HASH,
      "--json",
    );

    t.expectResult(result).toSucceed();
    expect(JSON.parse(result.stdout)).toMatchObject({
      deploymentId: DEPLOYMENT_ID,
    });
    t.expectResult(result).toContain("Source map main.js.map did not upload");
    expect(t.api.finalizeRequests).toHaveLength(1);
  });

  it.each([
    ["no manifest", async () => {}],
    [
      "a manifest with no maps",
      async () => await givenSourceMaps({ version: 1, maps: [] }, {}),
    ],
  ])("sends the create request it always did with %s", async (_, given) => {
    // An older server forbids nothing here, but the request must not change
    // for a build that has nothing to declare.
    await t.givenLoggedInWithProject(fixture("with-site"));
    await given();
    mockCreate();

    const result = await t.run("site", "deploy", "-y", "--git-hash", GIT_HASH);

    t.expectResult(result).toSucceed();
    expect(Object.keys(t.api.deploymentCreateRequests[0] as object)).toEqual([
      "git_hash",
      "asset_manifest",
    ]);
    expect(t.api.presignedUploadRequests).toHaveLength(0);
  });

  it("deploys against a server that signs no map uploads", async () => {
    await t.givenLoggedInWithProject(fixture("with-site"));
    await givenSourceMaps(MANIFEST);
    // An older server: it ignores `source_maps` and answers without the field.
    t.api.mockDeploymentCreate({
      deployment_id: DEPLOYMENT_ID,
      session_id: SESSION_ID,
      asset_uploads: null,
    });
    t.api.mockDeploymentFinalize({ deployment_id: DEPLOYMENT_ID });

    const result = await t.run("site", "deploy", "-y", "--git-hash", GIT_HASH);

    t.expectResult(result).toSucceed();
    expect(t.api.presignedUploadRequests).toHaveLength(0);
    expect(t.api.finalizeRequests).toHaveLength(1);
  });

  it("resolves a Worker build's bundles against its assets directory", async () => {
    await t.givenLoggedInWithProject(fixture("fullstack-project"));
    // The Worker serves build/client; its bundle is named from there.
    await givenSourceMaps(
      {
        version: 1,
        maps: [
          { file: "assets/app-123.js.map", bundle: "assets/app-123.js" },
          // A Worker module, not a file the deployment serves as an asset.
          { file: "index.js.map", bundle: "index.js" },
        ],
      },
      { "assets/app-123.js.map": MAP, "index.js.map": MAP },
    );
    mockCreate();
    t.api.mockPresignedUpload("/source-maps/assets/app-123.js");

    const result = await t.run("site", "deploy", "-y", "--git-hash", GIT_HASH);

    t.expectResult(result).toSucceed();
    const body = t.api.deploymentCreateRequests[0] as CreateBody & {
      source_maps?: Array<{ bundle: string }>;
    };
    expect(body.config?.main).toBe("index.js");
    expect(body.source_maps?.map((m) => m.bundle)).toEqual([
      "assets/app-123.js",
    ]);
    expect(t.api.presignedUploadRequests.map((r) => r.path)).toEqual([
      "/source-maps/assets/app-123.js",
    ]);
  });
});
