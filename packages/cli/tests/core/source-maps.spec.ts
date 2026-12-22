import { createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { collectSourceMaps } from "@/core/source-maps/collect.js";
import type { SourceMapArtifact } from "@/core/source-maps/schema.js";
import {
  pairSourceMapUploads,
  uploadSourceMaps,
} from "@/core/source-maps/upload.js";
import { collectArtifacts } from "@/core/version/artifacts.js";

const MAP = '{"version":3,"mappings":"AAAA"}';

/** Paths whose read fails, as a map's would once it is gone or locked. */
const unreadable = new Set<string>();
/** Every map PUT, as the shared upload saw it. A bundle in `failingPuts` is
 * refused, as an expired URL would be; one in `hangingPuts` never answers. */
const puts: Array<{
  path: string;
  contentType: string;
  what?: string;
  body: string;
}> = [];
const failingPuts = new Set<string>();
const hangingPuts = new Set<string>();
vi.mock("@/core/site/upload.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/core/site/upload.js")>()),
  putPresignedBody: async (
    upload: { path: string; contentType: string },
    body: Uint8Array,
    options: { what?: string; signal?: AbortSignal } = {},
  ) => {
    if (failingPuts.has(upload.path)) {
      throw new Error("Request has expired");
    }
    if (hangingPuts.has(upload.path)) {
      await new Promise((_, reject) =>
        options.signal?.addEventListener("abort", () =>
          reject(new Error("The operation was aborted")),
        ),
      );
    }
    puts.push({
      path: upload.path,
      contentType: upload.contentType,
      what: options.what,
      body: Buffer.from(body).toString(),
    });
  },
}));

vi.mock("@/core/utils/digest.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/core/utils/digest.js")>();
  return {
    ...actual,
    digestFile: async (absolutePath: string) => {
      if (unreadable.has(absolutePath)) {
        throw new Error(`EACCES: permission denied, open '${absolutePath}'`);
      }
      return await actual.digestFile(absolutePath);
    },
  };
});

function sha256(content: string): string {
  return `sha256:${createHash("sha256").update(content).digest("hex")}`;
}

describe("collectSourceMaps", () => {
  let projectRoot: string;
  let mapsDir: string;
  let warnings: string[];

  /** The files the build deploys, as the platform names them. */
  const collect = (bundles: string[] = ["assets/app.js"]) =>
    collectSourceMaps(projectRoot, bundles, {
      onWarning: (message) => warnings.push(message),
    });

  const givenManifest = (manifest: unknown) =>
    writeFile(join(mapsDir, "manifest.json"), JSON.stringify(manifest));

  beforeEach(async () => {
    projectRoot = await mkdtemp(join(tmpdir(), "b44-maps-"));
    mapsDir = join(projectRoot, ".base44", "source-maps");
    await mkdir(join(mapsDir, "assets"), { recursive: true });
    await writeFile(join(mapsDir, "assets", "app.js.map"), MAP);
    warnings = [];
    unreadable.clear();
  });

  afterEach(async () => {
    await rm(projectRoot, { recursive: true, force: true });
  });

  it("is absent without a manifest, so nothing new is declared", async () => {
    expect(await collect()).toBeUndefined();
    expect(warnings).toEqual([]);
  });

  it("describes each map by its bundle, size and full sha256", async () => {
    await givenManifest({
      version: 1,
      maps: [{ file: "assets/app.js.map", bundle: "assets/app.js" }],
    });

    expect(await collect()).toEqual([
      {
        bundle: "assets/app.js",
        file: "assets/app.js.map",
        // Resolved, so a temp folder reached through a link still compares.
        absolutePath: await realpath(join(mapsDir, "assets", "app.js.map")),
        size: MAP.length,
        digest: sha256(MAP),
      },
    ]);
  });

  it("keeps the first of two maps that name one bundle", async () => {
    await writeFile(join(mapsDir, "assets", "other.js.map"), "{}");
    await givenManifest({
      version: 1,
      maps: [
        { file: "assets/app.js.map", bundle: "assets/app.js" },
        { file: "assets/other.js.map", bundle: "assets/app.js" },
      ],
    });

    const maps = await collect();

    expect(maps?.map((m) => m.file)).toEqual(["assets/app.js.map"]);
    expect(warnings).toHaveLength(1);
  });

  it("does not follow a link out of its folder", async () => {
    const outside = join(projectRoot, "secret.txt");
    await writeFile(outside, "secret");
    await symlink(outside, join(mapsDir, "assets", "linked.js.map"));
    await givenManifest({
      version: 1,
      maps: [{ file: "assets/linked.js.map", bundle: "assets/app.js" }],
    });

    // The manifest is this build's, so it is declared, with no maps.
    expect(await collect()).toEqual([]);
    expect(warnings).toHaveLength(1);
  });

  it("does not follow a linked directory out of its folder", async () => {
    // A link anywhere on the path, not just the last segment: `assets/` itself
    // pointing elsewhere reaches the same files.
    const elsewhere = join(projectRoot, "elsewhere");
    await mkdir(elsewhere);
    await writeFile(join(elsewhere, "app.js.map"), MAP);
    await symlink(elsewhere, join(mapsDir, "linked"), "dir");
    await givenManifest({
      version: 1,
      maps: [{ file: "linked/app.js.map", bundle: "assets/app.js" }],
    });

    // The manifest is this build's, so it is declared, with no maps.
    expect(await collect()).toEqual([]);
    expect(warnings[0]).toContain("resolves outside");
  });

  it("skips a map it cannot read, and keeps the rest", async () => {
    // Every other check passed, so only the read itself can fail: its
    // permissions, or the file gone since it was listed. Never the publish.
    await writeFile(join(mapsDir, "assets", "vendor.js.map"), MAP);
    await givenManifest({
      version: 1,
      maps: [
        { file: "assets/app.js.map", bundle: "assets/app.js" },
        { file: "assets/vendor.js.map", bundle: "assets/vendor.js" },
      ],
    });
    unreadable.add(await realpath(join(mapsDir, "assets", "app.js.map")));

    const maps = await collect(["assets/app.js", "assets/vendor.js"]);

    expect(maps?.map((m) => m.bundle)).toEqual(["assets/vendor.js"]);
    expect(warnings).toEqual([
      expect.stringContaining("assets/app.js.map: it could not be read"),
    ]);
  });

  it("declares nothing when its only map cannot be read", async () => {
    await givenManifest({
      version: 1,
      maps: [{ file: "assets/app.js.map", bundle: "assets/app.js" }],
    });
    unreadable.add(await realpath(join(mapsDir, "assets", "app.js.map")));

    // The manifest is this build's, so it is declared, with no maps.
    expect(await collect()).toEqual([]);
  });

  it("says once that a manifest names nothing this build emitted", async () => {
    // The folder sits outside the output, so a build's own clean leaves it:
    // a manifest from an earlier build is one warning, not one per entry.
    await givenManifest({
      version: 1,
      maps: ["a", "b", "c", "d"].map((name) => ({
        file: `assets/${name}-old.js.map`,
        bundle: `assets/${name}-old.js`,
      })),
    });

    expect(await collect()).toBeUndefined();
    expect(warnings).toEqual([
      expect.stringContaining("left from an earlier build"),
    ]);
    expect(warnings[0]).toContain("and 1 more");
  });

  it("counts the unmatched bundles in one warning beside the maps it keeps", async () => {
    await givenManifest({
      version: 1,
      maps: [
        { file: "assets/app.js.map", bundle: "assets/app.js" },
        { file: "assets/old.js.map", bundle: "assets/old.js" },
        { file: "assets/older.js.map", bundle: "assets/older.js" },
      ],
    });

    const maps = await collect();

    expect(maps?.map((m) => m.bundle)).toEqual(["assets/app.js"]);
    expect(warnings).toEqual([
      expect.stringContaining("Skipping 2 source maps"),
    ]);
  });

  it("declares a manifest with no maps as having none", async () => {
    // Written by the plugin on purpose: `[]` is "no maps", where no field at
    // all is "this mode was off".
    await givenManifest({ version: 1, maps: [] });

    expect(await collect()).toEqual([]);
    expect(warnings).toEqual([]);
  });

  it.each([
    ["a parent segment", "assets/../../secret.txt"],
    ["an absolute path", "/etc/passwd"],
    ["a backslash", "assets\\app.js.map"],
    ["a drive", "C:/app.js.map"],
  ])("refuses a file with %s", async (_, file) => {
    await givenManifest({
      version: 1,
      maps: [{ file, bundle: "assets/app.js" }],
    });

    // The manifest is this build's, so it is declared, with no maps.
    expect(await collect()).toEqual([]);
    expect(warnings).toHaveLength(1);
  });

  it("refuses a bundle the build does not declare", async () => {
    await givenManifest({
      version: 1,
      maps: [{ file: "assets/app.js.map", bundle: "assets/app.js" }],
    });

    expect(await collect(["index.html"])).toBeUndefined();
    expect(warnings[0]).toContain("assets/app.js");
  });

  it("skips a manifest that is not an object of version 1", async () => {
    await givenManifest([{ file: "assets/app.js.map" }]);

    expect(await collect()).toBeUndefined();
    expect(warnings).toHaveLength(1);
  });
});

describe("collectArtifacts, with private source maps", () => {
  let projectRoot: string;

  beforeEach(async () => {
    projectRoot = await mkdtemp(join(tmpdir(), "b44-maps-root-"));
  });

  afterEach(async () => {
    await rm(projectRoot, { recursive: true, force: true });
  });

  it("never declares a map as an asset, even from an output folder that holds them", async () => {
    // An output folder of "." walks the whole project, `.base44/` included.
    const mapsDir = join(projectRoot, ".base44", "source-maps");
    await mkdir(mapsDir, { recursive: true });
    await writeFile(join(projectRoot, "index.html"), "<h1>Hi</h1>\n");
    await writeFile(join(projectRoot, "app.js"), "1");
    await writeFile(join(mapsDir, "app.js.map"), MAP);
    await writeFile(
      join(mapsDir, "manifest.json"),
      JSON.stringify({
        version: 1,
        maps: [{ file: "app.js.map", bundle: "app.js" }],
      }),
    );

    const artifacts = await collectArtifacts({
      root: projectRoot,
      configDir: join(projectRoot, "base44"),
      buildCommand: "npm run build",
      outputDir: projectRoot,
      entitiesDir: "entities",
      agentsDir: "agents",
      agentSkillsDir: "agent-skills",
      functionsDir: "functions",
      actorsDir: "actors",
      workflowsDir: "workflows",
    });

    expect(artifacts.assets.map((a) => a.path)).toEqual([
      "app.js",
      "index.html",
    ]);
    expect(artifacts.sourceMaps?.map((m) => m.bundle)).toEqual(["app.js"]);
  });
});

describe("pairSourceMapUploads", () => {
  const map = (bundle: string): SourceMapArtifact => ({
    bundle,
    file: `${bundle}.map`,
    absolutePath: `/maps/${bundle}.map`,
    size: MAP.length,
    digest: sha256(MAP),
  });
  const upload = (bundle: string, stored = false) => ({
    bundle,
    url: `https://s3.example/${bundle}`,
    contentType: "application/x-base44-source-map",
    contentLength: MAP.length,
    checksumSha256: "c2lnbmVk",
    stored,
  });

  it("pairs by bundle, once each, and reports what it could not pair", () => {
    const paired = pairSourceMapUploads(
      [map("assets/app.js"), map("assets/vendor.js")],
      [
        upload("assets/app.js"),
        upload("assets/app.js"),
        upload("assets/stray.js"),
      ],
    );

    expect(paired.puts.map((p) => p.map.bundle)).toEqual(["assets/app.js"]);
    expect(paired.leftOut).toBe(1);
    expect(paired.undeclared).toEqual(["assets/app.js", "assets/stray.js"]);
  });

  it("leaves every map out when nothing was signed", () => {
    expect(pairSourceMapUploads([map("assets/app.js")], [])).toEqual({
      puts: [],
      stored: [],
      leftOut: 1,
      undeclared: [],
    });
  });

  it("puts no map the server already stores, and never counts it as left out", () => {
    const paired = pairSourceMapUploads(
      [map("assets/app.js"), map("assets/vendor.js"), map("assets/gone.js")],
      [upload("assets/app.js", true), upload("assets/vendor.js")],
    );

    expect(paired.puts.map((p) => p.map.bundle)).toEqual(["assets/vendor.js"]);
    expect(paired.stored.map((p) => p.map.bundle)).toEqual(["assets/app.js"]);
    expect(paired.leftOut).toBe(1);
  });
});

describe("uploadSourceMaps", () => {
  let dir: string;
  let warnings: string[];

  const put = (name: string, contentLength = MAP.length) => ({
    map: {
      bundle: `assets/${name}.js`,
      file: `assets/${name}.js.map`,
      absolutePath: join(dir, `${name}.js.map`),
      size: MAP.length,
      digest: sha256(MAP),
    },
    upload: {
      bundle: `assets/${name}.js`,
      url: `https://s3.example/assets/${name}.js`,
      contentType: "application/x-base44-source-map",
      contentLength,
      checksumSha256: "c2lnbmVk",
      stored: false,
    },
  });

  const upload = (
    list: ReturnType<typeof put>[],
    options: { deadlineMs?: number } = {},
  ) =>
    uploadSourceMaps(list, {
      concurrency: 2,
      onWarning: (message) => warnings.push(message),
      ...options,
    });

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "b44-map-puts-"));
    for (const name of ["app", "vendor", "chunk"]) {
      await writeFile(join(dir, `${name}.js.map`), MAP);
    }
    warnings = [];
    puts.length = 0;
    failingPuts.clear();
    hangingPuts.clear();
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("PUTs each map with the signed values, named as a source map upload", async () => {
    expect(await upload([put("app")])).toBe(1);
    expect(puts).toEqual([
      {
        path: "assets/app.js",
        contentType: "application/x-base44-source-map",
        what: "uploading a source map",
        body: MAP,
      },
    ]);
    expect(warnings).toEqual([]);
  });

  it("sends nothing for a map whose size is not the signed one", async () => {
    expect(await upload([put("app", MAP.length + 1)])).toBe(0);
    expect(puts).toEqual([]);
    expect(warnings).toEqual([
      expect.stringMatching(/assets\/app\.js\.map did not upload.*bytes now/),
    ]);
  });

  it("warns rather than throwing when a PUT is refused", async () => {
    failingPuts.add("assets/app.js");

    expect(await upload([put("app"), put("vendor")])).toBe(1);
    expect(warnings).toEqual([expect.stringContaining("Request has expired")]);
  });

  it("drops the maps still going at the deadline, with one warning", async () => {
    // A stalled pipe: without the deadline this would hold the build up.
    hangingPuts.add("assets/app.js");
    hangingPuts.add("assets/vendor.js");

    expect(
      await upload([put("app"), put("vendor"), put("chunk")], {
        deadlineMs: 50,
      }),
    ).toBe(0);
    expect(puts).toEqual([]);
    expect(warnings).toEqual([
      "Stopped uploading source maps after 0s so they would not hold the build up: 3 of 3 did not upload, so their bundles have no map.",
    ]);
  });
});
