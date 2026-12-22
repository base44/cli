import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ky from "ky";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { putPresigned, putPresignedBody } from "../../src/core/site/upload.js";
import {
  createVersion,
  setEnvironmentVersion,
} from "../../src/core/version/api.js";
import type { ArtifactSet } from "../../src/core/version/schema.js";

/**
 * A real ky client over a fake network, so these exercise ky's own retry loop
 * rather than asserting the options we handed it. Configuration that reads
 * correctly and retries nothing is exactly the bug under test.
 */
const fakeFetch = vi.fn();
vi.mock("../../src/core/clients/index.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../src/core/clients/index.js")>();
  return {
    ...actual,
    getAppClient: () =>
      ky.create({
        prefixUrl: "https://api.test/api/apps/app-1/",
        fetch: (...args: unknown[]) => fakeFetch(...args),
      }),
  };
});

/** The PUTs to S3 go through their own ky, not the app client. */
vi.mock("../../src/core/site/upload.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/core/site/upload.js")>()),
  putPresigned: vi.fn(async () => {}),
  putPresignedBody: vi.fn(async () => {}),
}));

const DEPLOYED = {
  name: "production",
  version_id: "ver-1",
  manifest_hash: "sha256:abc",
  deployment_id: "dep-1",
};

function committed(): Response {
  return new Response(JSON.stringify(DEPLOYED), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function unavailable(): Response {
  return new Response("", { status: 503 });
}

/** What ky raises when OUR deadline expires — which says nothing about the server. */
function clientTimeout(): Error {
  const error = new Error("Request timed out");
  error.name = "TimeoutError";
  return error;
}

/** Read as each call is made: by assertion time the request body is consumed. */
const bodiesSent: unknown[] = [];
let plan: Array<() => Response | Error> = [];

/** What the network answers, in order. The last entry answers every call after. */
function answers(...entries: Array<() => Response | Error>): void {
  plan = entries;
}

describe("setEnvironmentVersion", () => {
  beforeEach(() => {
    fakeFetch.mockReset();
    bodiesSent.length = 0;
    plan = [committed];
    fakeFetch.mockImplementation(async (request: Request) => {
      bodiesSent.push(await request.clone().json());
      const answer = (plan.length > 1 ? plan.shift() : plan[0]) as () =>
        | Response
        | Error;
      const result = answer();
      if (result instanceof Error) {
        throw result;
      }
      return result;
    });
  });

  it("replays a keyed deploy whose response never arrived", async () => {
    // The case the key exists for: the server may well have committed, so the
    // second attempt is answered from the publication it already made rather
    // than making a second one.
    answers(clientTimeout, committed);

    const answer = await setEnvironmentVersion("production", "ver-1", {
      idempotencyKey: "key-1",
    });

    expect(answer.deploymentId).toBe("dep-1");
    expect(fakeFetch).toHaveBeenCalledTimes(2);
  });

  it("replays it with the same key, or the replay is a second publish", async () => {
    answers(clientTimeout, committed);

    await setEnvironmentVersion("production", "ver-1", {
      idempotencyKey: "key-1",
    });

    expect(bodiesSent[0]).toEqual({
      version_id: "ver-1",
      idempotency_key: "key-1",
    });
    expect(bodiesSent[1]).toEqual(bodiesSent[0]);
  });

  it("replays a keyed deploy the server failed to answer", async () => {
    answers(unavailable, committed);

    const answer = await setEnvironmentVersion("production", "ver-1", {
      idempotencyKey: "key-1",
    });

    expect(answer.deploymentId).toBe("dep-1");
    expect(fakeFetch).toHaveBeenCalledTimes(2);
  });

  it("does not replay without a key, because a repeat is a second publish", async () => {
    // Which is exactly what a deliberate redeploy is — so a dropped packet must
    // not quietly become two publications.
    answers(clientTimeout);

    await expect(
      setEnvironmentVersion("production", "ver-1"),
    ).rejects.toThrow();
    expect(fakeFetch).toHaveBeenCalledTimes(1);
  });

  it("gives up rather than replaying forever", async () => {
    answers(clientTimeout);

    await expect(
      setEnvironmentVersion("production", "ver-1", { idempotencyKey: "key-1" }),
    ).rejects.toThrow();
    expect(fakeFetch).toHaveBeenCalledTimes(4);
  });
});

describe("createVersion", () => {
  let dir: string;

  const file = (path: string) => ({
    path,
    absolutePath: join(dir, path),
    size: 4,
    digest: `sha256:${path}`,
  });
  const map = (bundle: string) => ({
    bundle,
    file: `${bundle}.map`,
    absolutePath: join(dir, `${bundle}.map`),
    size: 4,
    digest: `sha256:${bundle}.map`,
  });
  const signed = (stored: boolean, contentLength = 4) => ({
    url: "https://s3.example/signed",
    content_type: "application/octet-stream",
    content_length: contentLength,
    checksum_sha256: "c2lnbmVk",
    ...(stored ? { stored: true } : {}),
  });

  const artifacts: () => ArtifactSet = () => ({
    assets: [file("a.js"), file("b.js")],
    backendBundles: [],
    actors: [],
    entities: {},
    agents: {},
    mcpConfig: "",
    agentSkills: {},
    emails: {},
    workflows: {},
    sourceMaps: [map("a.js"), map("b.js")],
  });

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "b44-create-version-"));
    await writeFile(join(dir, "a.js.map"), "map!");
    await writeFile(join(dir, "b.js.map"), "map!");
    vi.mocked(putPresigned).mockClear();
    vi.mocked(putPresignedBody).mockClear();
    fakeFetch.mockReset();
    fakeFetch.mockImplementation(async (request: Request) => {
      const body = request.url.endsWith("/finalize")
        ? { version_id: "ver-1", manifest_hash: "sha256:abc" }
        : {
            session_id: "sess-1",
            // Every slot still signed, in order; the app already has a.js and
            // its map. b.js.map's length is its file's, which is checked.
            uploads: [
              { path: "a.js", ...signed(true, 100) },
              { path: "b.js", ...signed(false, 20) },
            ],
            source_map_uploads: [
              { bundle: "a.js", ...signed(true, 30) },
              { bundle: "b.js", ...signed(false, 4) },
            ],
          };
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("puts only what the platform does not store, and counts only that", async () => {
    const declared: number[] = [];
    const progress: string[] = [];
    const warnings: string[] = [];

    const created = await createVersion(artifacts(), {
      progress: {
        onDeclared: ({ fileCount }) => declared.push(fileCount),
        onUpload: ({ uploadedFiles, totalFiles }) =>
          progress.push(`${uploadedFiles}/${totalFiles}`),
      },
      onWarning: (message) => warnings.push(message),
    });

    expect(created.versionId).toBe("ver-1");
    expect(vi.mocked(putPresigned).mock.calls.map(([, path]) => path)).toEqual([
      join(dir, "b.js"),
    ]);
    expect(
      vi.mocked(putPresignedBody).mock.calls.map(([upload]) => upload.path),
    ).toEqual(["b.js"]);
    expect(declared).toEqual([2]);
    expect(progress).toEqual(["1/2", "2/2"]);
    // A stored map was accepted, not left out.
    expect(warnings).toEqual([]);
  });

  it("reports what it put and what was stored, by the signed lengths", async () => {
    const created = await createVersion(artifacts());

    expect(created).toEqual({
      versionId: "ver-1",
      manifestHash: "sha256:abc",
      upload: {
        filesUploaded: 2,
        filesStored: 2,
        bytesUploaded: 24,
        bytesStored: 130,
        durationMs: expect.any(Number),
      },
    });
  });

  it("times the upload phase, from the declare response to finalize", async () => {
    vi.mocked(putPresigned).mockImplementationOnce(
      () => new Promise((resolve) => setTimeout(resolve, 50)),
    );

    const { upload } = await createVersion(artifacts());

    expect(Number.isInteger(upload.durationMs)).toBe(true);
    expect(upload.durationMs).toBeGreaterThanOrEqual(40);
  });

  it("counts a map that did not land as neither uploaded nor stored", async () => {
    vi.mocked(putPresignedBody).mockRejectedValueOnce(new Error("expired"));
    const warnings: string[] = [];

    const { upload } = await createVersion(artifacts(), {
      onWarning: (message) => warnings.push(message),
    });

    expect(upload).toMatchObject({
      filesUploaded: 1,
      filesStored: 2,
      bytesUploaded: 20,
      bytesStored: 130,
    });
    expect(warnings.join("\n")).toContain("did not upload");
  });

  it("puts every file for a server that never says what it stores", async () => {
    // Today's servers: an absent `stored` is false.
    fakeFetch.mockImplementation(async (request: Request) => {
      const body = request.url.endsWith("/finalize")
        ? { version_id: "ver-1", manifest_hash: "sha256:abc" }
        : {
            session_id: "sess-1",
            uploads: [
              { path: "a.js", ...signed(false) },
              { path: "b.js", ...signed(false) },
            ],
          };
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    const declared: number[] = [];

    await createVersion(
      { ...artifacts(), sourceMaps: undefined },
      { progress: { onDeclared: ({ fileCount }) => declared.push(fileCount) } },
    );

    expect(vi.mocked(putPresigned)).toHaveBeenCalledTimes(2);
    expect(declared).toEqual([2]);
  });
});
