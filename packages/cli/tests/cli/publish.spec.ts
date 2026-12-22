import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { fixture, setupCLITests } from "./testkit/index.js";

const SESSION = "sess-1";
const INDEX = "<!doctype html><div id=root></div>";
const APP_JS = "console.log(1)";

function sha256(content: string | Uint8Array): string {
  return `sha256:${createHash("sha256").update(content).digest("hex")}`;
}

describe("publish command", () => {
  const t = setupCLITests();

  const mockPublishApi = (options: { storedDigests?: string[] } = {}) => {
    t.api
      .mockVersionDeclare(SESSION, options)
      .mockPresignedUpload("/index.html")
      .mockPresignedUpload("/assets/app.js")
      .mockVersionFinalize({ version_id: "ver-1", manifest_hash: "sha256:abc" })
      .mockEnvironmentSet({
        name: "production",
        version_id: "ver-1",
        manifest_hash: "sha256:abc",
        deployment_id: "dep-1",
      });
  };

  it("declares every built file by a full sha256 over its bytes", async () => {
    t.givenEnv({ BASE44_VERSIONS_API: "1" });
    await t.givenLoggedInWithProject(fixture("publishable"));
    mockPublishApi();

    const result = await t.run("publish", "--no-build");

    t.expectResult(result).toSucceed();
    expect(t.api.versionDeclareRequests[0]).toMatchObject({
      assets: [
        { path: "assets/app.js", size: APP_JS.length, digest: sha256(APP_JS) },
        { path: "index.html", size: INDEX.length, digest: sha256(INDEX) },
      ],
    });
  });

  it("sends the app's resources raw, keyed the way the platform names them", async () => {
    t.givenEnv({ BASE44_VERSIONS_API: "1" });
    await t.givenLoggedInWithProject(fixture("publishable"));
    mockPublishApi();

    const result = await t.run("publish", "--no-build");

    t.expectResult(result).toSucceed();
    expect(t.api.versionDeclareRequests[0]).toMatchObject({
      entities: {
        Todo: {
          name: "Todo",
          type: "object",
          properties: { title: { type: "string" } },
          // Passed through untouched: the platform's validation is
          // authoritative, and the CLI's own entity schema would refuse this.
          unknown_builder_field: true,
        },
      },
      agents: { helper: { name: "helper", instructions: "help" } },
    });
  });

  it("declares an app with no functions as having none", async () => {
    // Not an absent field: that is what an older CLI sends, and the platform
    // refuses it for an app whose functions it would then remove.
    t.givenEnv({ BASE44_VERSIONS_API: "1" });
    await t.givenLoggedInWithProject(fixture("publishable"));
    mockPublishApi();

    const result = await t.run("publish", "--no-build");

    t.expectResult(result).toSucceed();
    expect(t.api.versionDeclareRequests[0]).toMatchObject({
      backend_bundles: [],
    });
  });

  it("declares an app with no MCP config as having none", async () => {
    // Not an absent field, for the same reason as the functions above.
    t.givenEnv({ BASE44_VERSIONS_API: "1" });
    await t.givenLoggedInWithProject(fixture("publishable"));
    mockPublishApi();

    const result = await t.run("publish", "--no-build");

    t.expectResult(result).toSucceed();
    expect(t.api.versionDeclareRequests[0]).toMatchObject({ mcp_config: "" });
  });

  it("declares an app with no agent skills as having none", async () => {
    // Not an absent field, for the same reason as the functions above.
    t.givenEnv({ BASE44_VERSIONS_API: "1" });
    await t.givenLoggedInWithProject(fixture("publishable"));
    mockPublishApi();

    const result = await t.run("publish", "--no-build");

    t.expectResult(result).toSucceed();
    expect(t.api.versionDeclareRequests[0]).toMatchObject({ agent_skills: {} });
  });

  it("declares an app with no email templates as having none", async () => {
    // Not an absent field, for the same reason as the functions above.
    t.givenEnv({ BASE44_VERSIONS_API: "1" });
    await t.givenLoggedInWithProject(fixture("publishable"));
    mockPublishApi();

    const result = await t.run("publish", "--no-build");

    t.expectResult(result).toSucceed();
    expect(t.api.versionDeclareRequests[0]).toMatchObject({ emails: {} });
  });

  it("sends the app's workflow files as written, keyed by file name", async () => {
    t.givenEnv({ BASE44_VERSIONS_API: "1" });
    await t.givenLoggedInWithProject(fixture("publishable"));
    mockPublishApi();

    const result = await t.run("publish", "--no-build");

    t.expectResult(result).toSucceed();
    // `notes.json` beside it is not a workflow: the platform takes `.jsonc` only.
    expect(t.api.versionDeclareRequests[0]).toMatchObject({
      workflows: {
        "daily-digest": {
          name: "Daily digest",
          trigger: { config: { trigger_type: "scheduled" } },
        },
      },
    });
    expect(
      Object.keys(
        (t.api.versionDeclareRequests[0] as { workflows: object }).workflows,
      ),
    ).toEqual(["daily-digest"]);
  });

  for (const command of [
    ["publish", "--no-build"],
    ["versions", "create"],
  ]) {
    describe(command.join(" "), () => {
      it("omits file_buckets when disabled", async () => {
        t.givenEnv({ BASE44_VERSIONS_API: "1", BASE44_FILE_BUCKETS: "0" });
        await t.givenLoggedInWithProject(
          fixture("publishable-with-file-buckets"),
        );
        mockPublishApi();

        const result = await t.run(...command);

        t.expectResult(result).toSucceed();
        expect(t.api.versionDeclareRequests[0]).not.toHaveProperty(
          "file_buckets",
        );
      });

      it("declares an empty file_buckets map when enabled without buckets", async () => {
        t.givenEnv({ BASE44_VERSIONS_API: "1", BASE44_FILE_BUCKETS: "1" });
        await t.givenLoggedInWithProject(fixture("publishable"));
        mockPublishApi();

        const result = await t.run(...command);

        t.expectResult(result).toSucceed();
        expect(t.api.versionDeclareRequests[0]).toHaveProperty(
          "file_buckets",
          {},
        );
      });

      it("declares raw file_buckets by name, including blank files", async () => {
        t.givenEnv({ BASE44_VERSIONS_API: "1", BASE44_FILE_BUCKETS: "1" });
        await t.givenLoggedInWithProject(
          fixture("publishable-with-file-buckets"),
        );
        mockPublishApi();

        const result = await t.run(...command);

        t.expectResult(result).toSucceed();
        const written = await t.readProjectFile(
          "base44/file-buckets/Contracts.jsonc",
        );
        expect(t.api.versionDeclareRequests[0]).toHaveProperty("file_buckets", {
          Contracts: written,
          Retired: "",
        });
      });
    });
  }

  it("declares no routes for an app whose routes it cannot read", async () => {
    // Absent, not empty: an empty list would say the app has no pages.
    t.givenEnv({ BASE44_VERSIONS_API: "1" });
    await t.givenLoggedInWithProject(fixture("publishable"));
    mockPublishApi();

    const result = await t.run("publish", "--no-build");

    t.expectResult(result).toSucceed();
    expect(t.api.versionDeclareRequests[0]).not.toHaveProperty("routes");
  });

  it("declares the routes file it is given", async () => {
    t.givenEnv({ BASE44_VERSIONS_API: "1" });
    await t.givenLoggedInWithProject(fixture("publishable"));
    mockPublishApi();
    const dir = await mkdtemp(join(tmpdir(), "b44-routes-file-"));
    const routes = {
      pages: [
        {
          path: "/blog/:slug",
          name: "Post",
          file: "src/pages/Post.jsx",
          binding: { entity: "Post", param: "slug", field: "slug" },
        },
      ],
      home: "Post",
    };
    await writeFile(join(dir, "routes.json"), JSON.stringify(routes));

    const result = await t.run(
      "publish",
      "--no-build",
      "--routes-file",
      join(dir, "routes.json"),
    );

    t.expectResult(result).toSucceed();
    expect(t.api.versionDeclareRequests[0]).toMatchObject({ routes });
    await rm(dir, { recursive: true, force: true });
  });

  it("uploads every declared file with the checksum the server signed in", async () => {
    t.givenEnv({ BASE44_VERSIONS_API: "1" });
    await t.givenLoggedInWithProject(fixture("publishable"));
    mockPublishApi();

    const result = await t.run("publish", "--no-build");

    t.expectResult(result).toSucceed();
    const uploaded = t.api.presignedUploadRequests;
    expect(uploaded.map((u) => u.path).sort()).toEqual([
      "/assets/app.js",
      "/index.html",
    ]);
    expect(
      uploaded.find((u) => u.path === "/index.html")?.data.toString(),
    ).toBe(INDEX);
  });

  for (const command of [
    ["publish", "--no-build"],
    ["versions", "create"],
  ]) {
    it(`${command.join(" ")} uploads only the files the platform does not already store`, async () => {
      // Every slot is still signed, so the rest still pair by position: the
      // first slot is skipped, and the second still gets its own bytes.
      t.givenEnv({ BASE44_VERSIONS_API: "1" });
      await t.givenLoggedInWithProject(fixture("publishable"));
      mockPublishApi({ storedDigests: [sha256(APP_JS)] });

      const result = await t.run(...command);

      t.expectResult(result).toSucceed();
      expect(
        t.api.presignedUploadRequests.map((u) => ({
          path: u.path,
          data: u.data.toString(),
        })),
      ).toEqual([{ path: "/index.html", data: INDEX }]);
    });
  }

  it("records the version with no upload at all when the platform stores every file", async () => {
    // Finalize accepts a stored slot with nothing staged.
    t.givenEnv({ BASE44_VERSIONS_API: "1" });
    await t.givenLoggedInWithProject(fixture("publishable"));
    mockPublishApi({ storedDigests: [sha256(APP_JS), sha256(INDEX)] });

    const result = await t.run("publish", "--no-build", "--json");

    t.expectResult(result).toSucceed();
    expect(t.api.presignedUploadRequests).toEqual([]);
    expect(JSON.parse(result.stdout)).toMatchObject({ versionId: "ver-1" });
  });

  it("names the environment in the path and the version in the body", async () => {
    // Everything else — the app, the principal, env vars — is the platform's to
    // resolve, and there is deliberately no field for any of them.
    t.givenEnv({ BASE44_VERSIONS_API: "1" });
    await t.givenLoggedInWithProject(fixture("publishable"));
    mockPublishApi();

    const result = await t.run("publish", "--no-build");

    t.expectResult(result).toSucceed();
    expect(t.api.environmentNames).toEqual(["production"]);
    expect(
      Object.keys(t.api.versionDeployRequests[0] as object).sort(),
    ).toEqual(["idempotency_key", "version_id"]);
  });

  it("emits both references in the --json envelope", async () => {
    // Its own field names: `site deploy`'s `deploymentId` means a Cloudflare
    // script on the legacy lane, and a caller that could not tell the two apart
    // would publish by accident.
    t.givenEnv({ BASE44_VERSIONS_API: "1" });
    await t.givenLoggedInWithProject(fixture("publishable"));
    mockPublishApi();

    const result = await t.run("publish", "--no-build", "--json");

    t.expectResult(result).toSucceed();
    expect(JSON.parse(result.stdout)).toEqual({
      environment: "production",
      versionId: "ver-1",
      manifestHash: "sha256:abc",
      deploymentId: "dep-1",
      upload: {
        filesUploaded: 2,
        filesStored: 0,
        bytesUploaded: APP_JS.length + INDEX.length,
        bytesStored: 0,
        durationMs: expect.any(Number),
      },
    });
  });

  it("versions create emits the version and what its upload moved in the --json envelope", async () => {
    // The build sandbox reads this document: versionId and manifestHash as
    // before, and the upload split by what was put and what was stored.
    t.givenEnv({ BASE44_VERSIONS_API: "1" });
    await t.givenLoggedInWithProject(fixture("publishable"));
    mockPublishApi({ storedDigests: [sha256(APP_JS)] });

    const result = await t.run("versions", "create", "--json");

    t.expectResult(result).toSucceed();
    expect(JSON.parse(result.stdout)).toEqual({
      versionId: "ver-1",
      manifestHash: "sha256:abc",
      upload: {
        filesUploaded: 1,
        filesStored: 1,
        bytesUploaded: INDEX.length,
        bytesStored: APP_JS.length,
        durationMs: expect.any(Number),
      },
    });
  });

  it("names the step that failed", async () => {
    // A user's build failing, a rejected artifact set and a lost publication
    // race are three incidents with three responses.
    t.givenEnv({ BASE44_VERSIONS_API: "1" });
    await t.givenLoggedInWithProject(fixture("publishable"));
    t.api.mockVersionDeclareError({
      status: 409,
      body: { message: "this app declares 3 backend functions" },
    });

    const result = await t.run("publish", "--no-build", "--json");

    t.expectResult(result).toFail();
    expect(JSON.parse(result.stdout)).toMatchObject({
      step: "create_version",
      statusCode: 409,
    });
  });

  it("names create_version when the output directory is missing", async () => {
    // Local validation is part of producing the version. Before, this emitted an
    // envelope with no `step`, so a sandbox could not tell a rejected build
    // output from a transport failure.
    t.givenEnv({ BASE44_VERSIONS_API: "1" });
    await t.givenLoggedInWithProject(fixture("publishable"));

    const result = await t.run(
      "publish",
      "--no-build",
      "--output-dir",
      "does-not-exist",
      "--json",
    );

    t.expectResult(result).toFail();
    expect(JSON.parse(result.stdout).step).toBe("create_version");
  });

  it("builds first unless told not to", async () => {
    t.givenEnv({ BASE44_VERSIONS_API: "1" });
    await t.givenLoggedInWithProject(fixture("publishable"));
    mockPublishApi();

    const result = await t.run("publish");

    t.expectResult(result).toSucceed();
    expect(await t.readProjectFile("build-env.txt")).toBe(
      `BUILD_APP=${t.api.appId}`,
    );
  });
});

// The standalone binary cannot load the compiler, so only the npm build compiles.
describe.skipIf(process.env.CLI_TEST_RUNNER === "binary")(
  "publish command, for an app with backend functions",
  () => {
    const t = setupCLITests();
    const BUNDLE = "/backend-bundles/0.mjs";

    const mockFunctionsApi = () =>
      t.api
        .mockVersionDeclare(SESSION)
        .mockPresignedUpload("/index.html")
        .mockPresignedUpload("/assets/app.js")
        .mockPresignedUpload(BUNDLE)
        .mockVersionFinalize({
          version_id: "ver-1",
          manifest_hash: "sha256:abc",
        })
        .mockEnvironmentSet({
          name: "production",
          version_id: "ver-1",
          manifest_hash: "sha256:abc",
          deployment_id: "dep-1",
        });

    it("declares the compiled module and uploads exactly those bytes", async () => {
      t.givenEnv({ BASE44_VERSIONS_API: "1" });
      await t.givenLoggedInWithProject(fixture("publishable-with-functions"));
      mockFunctionsApi();

      const result = await t.run("publish", "--no-build");

      t.expectResult(result).toSucceed();
      const declared = t.api.versionDeclareRequests[0] as {
        backend_bundles: { module: { size: number; digest: string } }[];
      };
      expect(declared.backend_bundles).toMatchObject([
        {
          functions: [
            {
              name: "greet",
              entry: "main.ts",
              source: 'Deno.serve(() => new Response("hi"));\n',
            },
          ],
          wrapper: {
            secrets: "binding",
            post_response_telemetry: false,
            static_egress: "base44.static-egress.request-env.v2",
          },
        },
      ]);
      const module = t.api.presignedUploadRequests.find(
        (u) => u.path === BUNDLE,
      )?.data;
      expect(module?.toString()).toMatch(
        /^\/\/!b44:1 \{"functions":\["greet"\]/,
      );
      expect(declared.backend_bundles[0].module).toEqual({
        size: module?.length,
        digest: sha256(module ?? ""),
      });
    });

    // Both commands that record a version take the mode, and the module that
    // uploads is the one the declaration describes.
    for (const command of [["publish"], ["versions", "create"]]) {
      it(`${command.join(" ")} compiles for runtime secrets with --runtime-secrets`, async () => {
        t.givenEnv({ BASE44_VERSIONS_API: "1" });
        await t.givenLoggedInWithProject(fixture("publishable-with-functions"));
        mockFunctionsApi();

        const result = await t.run(
          ...command,
          ...(command[0] === "publish" ? ["--no-build"] : []),
          "--runtime-secrets",
        );

        t.expectResult(result).toSucceed();
        const declared = t.api.versionDeclareRequests[0] as {
          backend_bundles: {
            module: { digest: string };
            wrapper: { secrets: string };
          }[];
        };
        expect(declared.backend_bundles).toMatchObject([
          {
            functions: [{ name: "greet" }],
            wrapper: {
              secrets: "blob_pull",
              post_response_telemetry: false,
              static_egress: "base44.static-egress.request-env.v2",
            },
          },
        ]);
        const module = t.api.presignedUploadRequests.find(
          (u) => u.path === BUNDLE,
        )?.data;
        expect(module?.toString()).toMatch(/"runtimeSecrets":true/);
        expect(declared.backend_bundles[0].module.digest).toBe(
          sha256(module ?? ""),
        );
      });
    }

    it("names the build step when a function does not compile, before declaring", async () => {
      t.givenEnv({ BASE44_VERSIONS_API: "1" });
      await t.givenLoggedInWithProject(fixture("publishable-with-functions"));
      const broken = join(
        t.getTempDir(),
        "project",
        "base44",
        "functions",
        "broken",
      );
      await mkdir(broken, { recursive: true });
      await writeFile(join(broken, "entry.ts"), "Deno.serve(() => {\n");
      mockFunctionsApi();

      const result = await t.run("publish", "--no-build", "--json");

      t.expectResult(result).toFail();
      const envelope = JSON.parse(result.stdout);
      expect(envelope).toMatchObject({ step: "build", code: "INVALID_INPUT" });
      expect(envelope.details.join("\n")).toContain("broken");
      expect(t.api.versionDeclareRequests).toEqual([]);
    });
  },
);

describe.skipIf(process.env.CLI_TEST_RUNNER === "binary")(
  "publish command, for an app with actors",
  () => {
    const t = setupCLITests();
    const ACTOR_SLOTS = ["/actors/ChatRoom.mjs", "/actors/Counter.mjs"];

    /** with-actors builds no site of its own; publish needs one to enter. */
    async function givenActorApp(): Promise<void> {
      // An actor's runtime imports npm:@base44/sdk, so the compile caches npm
      // packages. On Windows @deno/loader caches under USERPROFILE and the
      // compiler allows reads under LOCALAPPDATA; the testkit moves only the
      // first, so name the cache explicitly, as production does.
      t.givenEnv({ DENO_DIR: join(t.getTempDir(), "deno") });
      await t.givenLoggedInWithProject(fixture("with-actors"));
      const dist = join(t.getTempDir(), "project", "dist");
      await mkdir(dist, { recursive: true });
      await writeFile(join(dist, "index.html"), INDEX);
    }

    const mockActorsApi = (...extraSlots: string[]) => {
      t.api.mockVersionDeclare(SESSION).mockPresignedUpload("/index.html");
      for (const slot of [...extraSlots, ...ACTOR_SLOTS]) {
        t.api.mockPresignedUpload(slot);
      }
      t.api
        .mockVersionFinalize({
          version_id: "ver-1",
          manifest_hash: "sha256:abc",
        })
        .mockEnvironmentSet({
          name: "production",
          version_id: "ver-1",
          manifest_hash: "sha256:abc",
          deployment_id: "dep-1",
        });
    };

    const uploaded = (path: string) =>
      t.api.presignedUploadRequests.find((u) => u.path === path)?.data;

    it("declares each actor at its folder's entry, with the source as written", async () => {
      // Counter is an entry.js, keyed entry.ts all the same: that path is how
      // the compiler, and the platform, know an entry is an actor. ChatRoom
      // imports base44/shared, so it compiles only if that module came along.
      t.givenEnv({ BASE44_VERSIONS_API: "1" });
      await givenActorApp();
      mockActorsApi();

      const result = await t.run("publish", "--no-build");

      t.expectResult(result).toSucceed();
      const declared = t.api.versionDeclareRequests[0] as {
        actors: { name: string; module: { size: number; digest: string } }[];
      };
      expect(declared.actors).toEqual([
        {
          name: "ChatRoom",
          entry: "base44/actors/ChatRoom/entry.ts",
          source: await t.readProjectFile("base44/actors/ChatRoom/entry.ts"),
          module: { size: expect.any(Number), digest: expect.any(String) },
          static_egress: "base44.static-egress.request-env.v2",
        },
        {
          name: "Counter",
          entry: "base44/actors/Counter/entry.ts",
          source: await t.readProjectFile("base44/actors/Counter/entry.js"),
          module: { size: expect.any(Number), digest: expect.any(String) },
          static_egress: "base44.static-egress.request-env.v2",
        },
      ]);
      expect(declared).toMatchObject({ backend_bundles: [] });
    });

    it("uploads each actor's module at its own slot, after every other file", async () => {
      t.givenEnv({ BASE44_VERSIONS_API: "1" });
      await givenActorApp();
      mockActorsApi();

      const result = await t.run("publish", "--no-build");

      t.expectResult(result).toSucceed();
      const declared = t.api.versionDeclareRequests[0] as {
        actors: { name: string; module: { size: number; digest: string } }[];
      };
      for (const actor of declared.actors) {
        const module = uploaded(`/actors/${actor.name}.mjs`);
        expect(actor.module).toEqual({
          size: module?.length,
          digest: sha256(module ?? ""),
        });
      }
    });

    it("stages actors after the bundles, so neither moves the other's slot", async () => {
      t.givenEnv({ BASE44_VERSIONS_API: "1" });
      await givenActorApp();
      const greet = join(
        t.getTempDir(),
        "project",
        "base44",
        "functions",
        "greet",
      );
      await mkdir(greet, { recursive: true });
      await writeFile(
        join(greet, "entry.ts"),
        'Deno.serve(() => new Response("hi"));\n',
      );
      mockActorsApi("/backend-bundles/0.mjs");

      const result = await t.run("publish", "--no-build");

      t.expectResult(result).toSucceed();
      const declared = t.api.versionDeclareRequests[0] as {
        backend_bundles: { module: { digest: string } }[];
        actors: { name: string; module: { digest: string } }[];
      };
      expect(sha256(uploaded("/backend-bundles/0.mjs") ?? "")).toBe(
        declared.backend_bundles[0].module.digest,
      );
      expect(sha256(uploaded("/actors/ChatRoom.mjs") ?? "")).toBe(
        declared.actors[0].module.digest,
      );
    });

    it("declares an app with no actors as having none", async () => {
      // Not an absent field: that is what an older CLI sends, and the platform
      // refuses it for an app whose actors it would then drop.
      t.givenEnv({ BASE44_VERSIONS_API: "1" });
      await t.givenLoggedInWithProject(fixture("publishable"));
      t.api
        .mockVersionDeclare(SESSION)
        .mockPresignedUpload("/index.html")
        .mockPresignedUpload("/assets/app.js")
        .mockVersionFinalize({
          version_id: "ver-1",
          manifest_hash: "sha256:abc",
        })
        .mockEnvironmentSet({
          name: "production",
          version_id: "ver-1",
          manifest_hash: "sha256:abc",
          deployment_id: "dep-1",
        });

      const result = await t.run("publish", "--no-build");

      t.expectResult(result).toSucceed();
      expect(t.api.versionDeclareRequests[0]).toMatchObject({ actors: [] });
    });

    it("names the build step when an actor does not compile, before declaring", async () => {
      t.givenEnv({ BASE44_VERSIONS_API: "1" });
      await givenActorApp();
      const broken = join(
        t.getTempDir(),
        "project",
        "base44",
        "actors",
        "Broken",
      );
      await mkdir(broken, { recursive: true });
      await writeFile(
        join(broken, "entry.ts"),
        "export default class Broken {\n",
      );
      mockActorsApi();

      const result = await t.run("publish", "--no-build", "--json");

      t.expectResult(result).toFail();
      const envelope = JSON.parse(result.stdout);
      expect(envelope).toMatchObject({ step: "build", code: "INVALID_INPUT" });
      expect(envelope.details.join("\n")).toContain("Broken");
      expect(t.api.versionDeclareRequests).toEqual([]);
    });
  },
);

describe.runIf(process.env.CLI_TEST_RUNNER === "binary")(
  "publish command, from the standalone binary",
  () => {
    const t = setupCLITests();

    it("refuses an app with actors before declaring anything", async () => {
      t.givenEnv({ BASE44_VERSIONS_API: "1" });
      await t.givenLoggedInWithProject(fixture("with-actors"));
      const dist = join(t.getTempDir(), "project", "dist");
      await mkdir(dist, { recursive: true });
      await writeFile(join(dist, "index.html"), INDEX);
      t.api.mockVersionDeclare(SESSION);

      const result = await t.run("publish", "--no-build", "--json");

      t.expectResult(result).toFail();
      expect(JSON.parse(result.stdout)).toMatchObject({
        step: "build",
        code: "DEPENDENCY_NOT_FOUND",
      });
      expect(t.api.versionDeclareRequests).toEqual([]);
    });

    it("refuses an app with backend functions before declaring anything", async () => {
      t.givenEnv({ BASE44_VERSIONS_API: "1" });
      await t.givenLoggedInWithProject(fixture("publishable-with-functions"));
      t.api.mockVersionDeclare(SESSION);

      const result = await t.run("publish", "--no-build", "--json");

      t.expectResult(result).toFail();
      expect(JSON.parse(result.stdout)).toMatchObject({
        step: "build",
        code: "DEPENDENCY_NOT_FOUND",
      });
      expect(t.api.versionDeclareRequests).toEqual([]);
    });
  },
);

describe("versions deploy points an environment", () => {
  const t = setupCLITests();

  it("serves an existing version with no build and no upload", async () => {
    // Which is also what a rollback is: the same call with an older version id.
    t.givenEnv({ BASE44_VERSIONS_API: "1" });
    await t.givenLoggedInWithProject(fixture("publishable"));
    t.api.mockEnvironmentSet({
      name: "production",
      version_id: "ver-old",
      manifest_hash: "sha256:old",
      deployment_id: "dep-9",
    });

    const result = await t.run("versions", "deploy", "ver-old", "--json");

    t.expectResult(result).toSucceed();
    expect(t.api.environmentNames).toEqual(["production"]);
    expect(t.api.presignedUploadRequests).toEqual([]);
    expect(JSON.parse(result.stdout)).toEqual({
      name: "production",
      versionId: "ver-old",
      manifestHash: "sha256:old",
      deploymentId: "dep-9",
    });
  });
});

describe("the versions lane is gated", () => {
  const t = setupCLITests();

  it("does not exist with the gate off", async () => {
    // Not hidden — absent. A command that runs but is unlisted is discoverable
    // by anyone who reads the source, and cannot be un-shipped once someone
    // scripts against it.
    await t.givenLoggedInWithProject(fixture("publishable"));

    for (const argv of [["publish"], ["versions", "deploy", "ver-1"]]) {
      const result = await t.run(...argv);

      t.expectResult(result).toFail();
      t.expectResult(result).toContain("unknown command");
    }
  });

  it("is absent from --help with the gate off", async () => {
    await t.givenLoggedInWithProject(fixture("publishable"));

    const result = await t.run("--help");

    expect(result.stdout).not.toContain("publish");
    expect(result.stdout).not.toContain("versions");
  });

  it("appears once the gate is on", async () => {
    t.givenEnv({ BASE44_VERSIONS_API: "1" });
    await t.givenLoggedInWithProject(fixture("publishable"));

    const result = await t.run("--help");

    expect(result.stdout).toContain("publish");
    expect(result.stdout).toContain("versions");
  });
});

describe("publish command, for an app with a server of its own", () => {
  const t = setupCLITests();

  // The Worker's own build directory, and the assets directory it serves from.
  const SERVER_INDEX =
    'import handler from "./assets/chunk-abc.js";\nexport default { fetch: handler };\n';
  const CLIENT_INDEX = "<h1>Hello</h1>\n";

  const mockFullStackApi = () =>
    t.api
      .mockVersionDeclare(SESSION)
      .mockPresignedUpload("/index.html")
      .mockPresignedUpload("/assets/app-123.js")
      .mockPresignedUpload("/index.js")
      .mockPresignedUpload("/index.js.map")
      .mockPresignedUpload("/assets/chunk-abc.js")
      .mockVersionFinalize({ version_id: "ver-1", manifest_hash: "sha256:abc" })
      .mockEnvironmentSet({
        name: "production",
        version_id: "ver-1",
        manifest_hash: "sha256:abc",
        deployment_id: "dep-1",
      });

  async function publish() {
    t.givenEnv({ BASE44_VERSIONS_API: "1" });
    await t.givenLoggedInWithProject(fixture("fullstack-project"));
    mockFullStackApi();
    return await t.run("publish", "--no-build");
  }

  it("declares the Worker alongside the frontend, in one version", async () => {
    // One build, one source commit, one version — the app's assets and the
    // app's server are the same app.
    const result = await publish();

    t.expectResult(result).toSucceed();
    expect(t.api.versionDeclareRequests[0]).toMatchObject({
      site_worker: {
        main: "index.js",
        compatibility_date: "2025-04-01",
        compatibility_flags: ["nodejs_compat"],
      },
    });
  });

  it("takes the assets from the Worker's own directory", async () => {
    // Collecting the project's build output instead would ask the platform to
    // serve the Worker's files from S3, past every route it owns.
    const result = await publish();

    t.expectResult(result).toSucceed();
    const declared = t.api.versionDeclareRequests[0] as {
      assets: Array<{ path: string }>;
      site_worker: { modules: Array<{ path: string }> };
    };
    expect(declared.assets.map((f) => f.path)).toEqual([
      "assets/app-123.js",
      "index.html",
    ]);
    expect(declared.site_worker.modules.map((m) => m.path).sort()).toEqual([
      "assets/chunk-abc.js",
      "index.js",
      "index.js.map",
    ]);
  });

  it("puts each declared file's own bytes at the URL signed for it", async () => {
    // Paired by position, not by path: `index.js` names a module here and an
    // asset in other builds, and swapping the two would upload each under the
    // other's checksum.
    const result = await publish();

    t.expectResult(result).toSucceed();
    const uploaded = new Map(
      t.api.presignedUploadRequests.map((u) => [u.path, u.data.toString()]),
    );
    expect(uploaded.get("/index.js")).toBe(SERVER_INDEX);
    expect(uploaded.get("/index.html")).toBe(CLIENT_INDEX);
  });
});

describe("publish command, for a build with private source maps", () => {
  const t = setupCLITests();

  const MAP = '{"version":3,"sources":["src/app.ts"],"mappings":"AAAA"}';
  const MANIFEST = {
    version: 1,
    maps: [{ file: "assets/app.js.map", bundle: "assets/app.js" }],
  };

  /** Where `@base44/vite-plugin` leaves them: beside the output, never in it. */
  const sourceMapsDir = () =>
    join(t.getTempDir(), "project", ".base44", "source-maps");

  const givenSourceMaps = async (
    manifest: unknown,
    files: Record<string, string> = { "assets/app.js.map": MAP },
  ) => {
    const dir = sourceMapsDir();
    await mkdir(dir, { recursive: true });
    for (const [file, content] of Object.entries(files)) {
      await mkdir(join(dir, file, ".."), { recursive: true });
      await writeFile(join(dir, file), content);
    }
    await writeFile(
      join(dir, "manifest.json"),
      typeof manifest === "string" ? manifest : JSON.stringify(manifest),
    );
  };

  const mockPublishApi = (
    options: { leaveOutSourceMaps?: string[]; storedDigests?: string[] } = {},
  ) =>
    t.api
      .mockVersionDeclare(SESSION, options)
      .mockPresignedUpload("/index.html")
      .mockPresignedUpload("/assets/app.js")
      .mockPresignedUpload("/source-maps/assets/app.js")
      .mockVersionFinalize({ version_id: "ver-1", manifest_hash: "sha256:abc" })
      .mockEnvironmentSet({
        name: "production",
        version_id: "ver-1",
        manifest_hash: "sha256:abc",
        deployment_id: "dep-1",
      });

  it("declares each map by the asset it maps, with its size and digest", async () => {
    t.givenEnv({ BASE44_VERSIONS_API: "1" });
    await t.givenLoggedInWithProject(fixture("publishable"));
    await givenSourceMaps(MANIFEST);
    mockPublishApi();

    const result = await t.run("publish", "--no-build");

    t.expectResult(result).toSucceed();
    expect(t.api.versionDeclareRequests[0]).toMatchObject({
      source_maps: [
        { bundle: "assets/app.js", size: MAP.length, digest: sha256(MAP) },
      ],
    });
  });

  it("uploads each signed map to its own URL, and never as an asset", async () => {
    t.givenEnv({ BASE44_VERSIONS_API: "1" });
    await t.givenLoggedInWithProject(fixture("publishable"));
    await givenSourceMaps(MANIFEST);
    mockPublishApi();

    const result = await t.run("publish", "--no-build");

    t.expectResult(result).toSucceed();
    const declared = t.api.versionDeclareRequests[0] as {
      assets: { path: string }[];
    };
    expect(declared.assets.map((a) => a.path)).toEqual([
      "assets/app.js",
      "index.html",
    ]);
    const map = t.api.presignedUploadRequests.find(
      (u) => u.path === "/source-maps/assets/app.js",
    );
    expect(map?.data.toString()).toBe(MAP);
    // Echoed as the server signed it, never derived.
    expect(map?.contentType).toBe("application/x-base44-source-map");
  });

  it("uploads nothing for a map the server left out", async () => {
    // Dropped, too large, or past the build's allowance: the platform has
    // already recorded why, and wants no bytes for it.
    t.givenEnv({ BASE44_VERSIONS_API: "1" });
    await t.givenLoggedInWithProject(fixture("publishable"));
    await givenSourceMaps(MANIFEST);
    mockPublishApi({ leaveOutSourceMaps: ["assets/app.js"] });

    const result = await t.run("publish", "--no-build");

    t.expectResult(result).toSucceed();
    // Said, as a count: otherwise a later unmapped error has no visible cause.
    t.expectResult(result).toContain("1 of 1 source maps were not accepted");
    expect(t.api.presignedUploadRequests.map((u) => u.path).sort()).toEqual([
      "/assets/app.js",
      "/index.html",
    ]);
  });

  it("uploads no map the platform already stores, and does not call it left out", async () => {
    // Signed, so accepted: the platform has its bytes and wants none.
    t.givenEnv({ BASE44_VERSIONS_API: "1" });
    await t.givenLoggedInWithProject(fixture("publishable"));
    await givenSourceMaps(MANIFEST);
    mockPublishApi({ storedDigests: [sha256(MAP)] });

    const result = await t.run("publish", "--no-build");

    t.expectResult(result).toSucceed();
    t.expectResult(result).toNotContain("not accepted");
    expect(t.api.presignedUploadRequests.map((u) => u.path).sort()).toEqual([
      "/assets/app.js",
      "/index.html",
    ]);
  });

  it("still publishes when a map fails to upload", async () => {
    // The platform records a map that never landed as omitted; the app it
    // maps is complete without it.
    t.givenEnv({ BASE44_VERSIONS_API: "1" });
    await t.givenLoggedInWithProject(fixture("publishable"));
    await givenSourceMaps(MANIFEST);
    t.api.mockError("put", "/presigned/source-maps/assets/app.js", {
      status: 403,
      body: { message: "Request has expired" },
    });
    mockPublishApi();

    const result = await t.run("publish", "--no-build", "--json");

    t.expectResult(result).toSucceed();
    expect(JSON.parse(result.stdout)).toMatchObject({ versionId: "ver-1" });
    t.expectResult(result).toContain("did not upload");
  });

  it("skips a manifest it cannot read, and publishes without maps", async () => {
    t.givenEnv({ BASE44_VERSIONS_API: "1" });
    await t.givenLoggedInWithProject(fixture("publishable"));
    await givenSourceMaps("{ not json");
    mockPublishApi();

    const result = await t.run("publish", "--no-build");

    t.expectResult(result).toSucceed();
    t.expectResult(result).toContain("Skipping source maps");
    expect(t.api.versionDeclareRequests[0]).not.toHaveProperty("source_maps");
  });

  it("skips a manifest of a version it does not know", async () => {
    t.givenEnv({ BASE44_VERSIONS_API: "1" });
    await t.givenLoggedInWithProject(fixture("publishable"));
    await givenSourceMaps({ ...MANIFEST, version: 2 });
    mockPublishApi();

    const result = await t.run("publish", "--no-build");

    t.expectResult(result).toSucceed();
    expect(t.api.versionDeclareRequests[0]).not.toHaveProperty("source_maps");
  });

  it("skips an entry that climbs out of its folder or names no built file", async () => {
    t.givenEnv({ BASE44_VERSIONS_API: "1" });
    await t.givenLoggedInWithProject(fixture("publishable"));
    await givenSourceMaps({
      version: 1,
      maps: [
        { file: "../../site-output/index.html", bundle: "index.html" },
        { file: "/etc/passwd", bundle: "index.html" },
        { file: "assets/gone.js.map", bundle: "assets/gone.js" },
        { file: "assets/app.js.map" },
        MANIFEST.maps[0],
      ],
    });
    mockPublishApi();

    const result = await t.run("publish", "--no-build");

    t.expectResult(result).toSucceed();
    expect(
      (t.api.versionDeclareRequests[0] as { source_maps: unknown[] })
        .source_maps,
    ).toEqual([
      { bundle: "assets/app.js", size: MAP.length, digest: sha256(MAP) },
    ]);
  });

  it("declares a manifest with no maps as having none", async () => {
    // The plugin writes one so the platform can tell "no maps" from "off".
    t.givenEnv({ BASE44_VERSIONS_API: "1" });
    await t.givenLoggedInWithProject(fixture("publishable"));
    await givenSourceMaps({ version: 1, maps: [] }, {});
    mockPublishApi();

    const result = await t.run("publish", "--no-build");

    t.expectResult(result).toSucceed();
    expect(t.api.versionDeclareRequests[0]).toMatchObject({ source_maps: [] });
  });

  it("declares nothing new without a manifest", async () => {
    // The platform forbids unknown fields, so one that predates maps would
    // refuse the version outright.
    t.givenEnv({ BASE44_VERSIONS_API: "1" });
    await t.givenLoggedInWithProject(fixture("publishable"));
    await mkdir(join(sourceMapsDir(), "assets"), { recursive: true });
    await writeFile(join(sourceMapsDir(), "assets", "app.js.map"), MAP);
    mockPublishApi();

    const result = await t.run("publish", "--no-build");

    t.expectResult(result).toSucceed();
    expect(t.api.versionDeclareRequests[0]).not.toHaveProperty("source_maps");
    expect(t.api.presignedUploadRequests.map((u) => u.path).sort()).toEqual([
      "/assets/app.js",
      "/index.html",
    ]);
  });
});
