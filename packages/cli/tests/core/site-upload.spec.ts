import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "../../src/core/errors.js";
import {
  putPresignedBody,
  uploadDeploymentAssets,
} from "../../src/core/site/upload.js";

/**
 * Real ky over a fake network, so these exercise ky's own retry and timeout
 * rather than the options we hand it: a retry policy that reads correctly and
 * never retries a timeout is exactly the bug under test.
 */
const fakeFetch = vi.fn<(request: Request) => Promise<Response>>();

/** Made-up credentials, in the places a presigned S3 URL and its errors carry them. */
const SECRETS = [
  "FAKEACCESSKEYID",
  "FAKESESSIONTOKEN",
  "FAKESIGNATURE",
  "FAKESTRINGTOSIGN",
];
const UNSIGNED_URL = "https://bucket.s3.example/apps/app-1/assets/app.js";
const SIGNED_URL =
  `${UNSIGNED_URL}?X-Amz-Algorithm=AWS4-HMAC-SHA256` +
  "&X-Amz-Credential=FAKEACCESSKEYID%2F20261217%2Fus-east-1%2Fs3%2Faws4_request" +
  "&X-Amz-Security-Token=FAKESESSIONTOKEN&X-Amz-Signature=FAKESIGNATURE";

const UPLOAD = {
  path: "/assets/app.js",
  contentType: "text/javascript",
  contentLength: 4,
  url: SIGNED_URL,
  checksumSha256: "c2lnbmVk",
};
const BODY = new TextEncoder().encode("app!");

/** What S3 answers a PUT whose signature does not match: it quotes it all back. */
const SIGNATURE_MISMATCH =
  '<?xml version="1.0" encoding="UTF-8"?>\n<Error>' +
  "<Code>SignatureDoesNotMatch</Code>" +
  "<Message>The request signature we calculated does not match the signature you provided. Check your key and signing method.</Message>" +
  "<AWSAccessKeyId>FAKEACCESSKEYID</AWSAccessKeyId>" +
  "<StringToSign>AWS4-HMAC-SHA256 20261217T000000Z FAKESTRINGTOSIGN</StringToSign>" +
  "<SignatureProvided>FAKESIGNATURE</SignatureProvided>" +
  "<RequestId>FAKEREQUESTID</RequestId></Error>";

type Answer = (request: Request) => Promise<Response>;

/** A connection that never answers, until the attempt is aborted. */
const stall: Answer = (request) =>
  new Promise((_, reject) => {
    request.signal.addEventListener("abort", () =>
      reject(request.signal.reason),
    );
  });
const stored: Answer = async () => new Response(null, { status: 200 });
const refused: Answer = async () =>
  new Response(SIGNATURE_MISMATCH, {
    status: 403,
    statusText: "Forbidden",
    headers: { "content-type": "application/xml" },
  });
const bucketCompleted: Answer = async () =>
  Response.json({ success: true, result: { jwt: "completion-jwt" } });

let plan: Answer[] = [];
/** What the network answers, in order. The last entry answers every call after. */
function answers(...entries: Answer[]): void {
  plan = entries;
}

/** Each request as it was sent: by assertion time its body is consumed. */
const sent: Array<{ url: string; checksum: string | null; body: string }> = [];

/** Lets real I/O (a file read before the first attempt) finish under fake timers. */
async function untilAttempts(count: number): Promise<void> {
  while (fakeFetch.mock.calls.length < count) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

/** Everything about an error that reaches a terminal, `--json` or error reporting. */
function reported(error: ApiError): string {
  return JSON.stringify({
    message: error.message,
    stack: error.stack,
    details: error.details,
    hints: error.hints,
    requestUrl: error.requestUrl,
    responseBody: error.responseBody,
    cause: error.cause === undefined ? undefined : String(error.cause),
  });
}

async function failure(promise: Promise<unknown>): Promise<ApiError> {
  const error = await promise.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  expect(error).toBeInstanceOf(ApiError);
  return error as ApiError;
}

beforeEach(() => {
  sent.length = 0;
  plan = [stored];
  fakeFetch.mockImplementation(async (request: Request) => {
    sent.push({
      url: request.url,
      checksum: request.headers.get("x-amz-checksum-sha256"),
      body: await request.clone().text(),
    });
    const answer = plan.length > 1 ? plan.shift() : plan[0];
    return await (answer as Answer)(request);
  });
  vi.stubGlobal("fetch", fakeFetch);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("putPresignedBody", () => {
  it("retries an attempt that timed out, with the same signed request", async () => {
    answers(stall, stored);

    await putPresignedBody(UPLOAD, BODY, { timeout: 50 });

    expect(sent).toHaveLength(2);
    expect(sent[1]).toEqual(sent[0]);
    expect(sent[0]).toEqual({
      url: SIGNED_URL,
      checksum: "c2lnbmVk",
      body: "app!",
    });
  });

  it("gives up after three attempts that all timed out", async () => {
    answers(stall);

    await failure(putPresignedBody(UPLOAD, BODY, { timeout: 50 }));

    expect(fakeFetch).toHaveBeenCalledTimes(3);
  });

  it("names a timed-out upload's URL without the credentials in its query", async () => {
    answers(stall);

    const error = await failure(
      putPresignedBody(UPLOAD, BODY, { timeout: 50 }),
    );

    expect(error.message).toBe(
      `Error uploading static assets: Request timed out: PUT ${UNSIGNED_URL}`,
    );
    expect(error.cause).toBeUndefined();
    for (const secret of SECRETS) {
      expect(reported(error)).not.toContain(secret);
    }
  });

  it("reports a refused upload by S3's code and message, without the credentials it quotes back", async () => {
    answers(refused);

    const error = await failure(putPresignedBody(UPLOAD, BODY));

    // An expired or mis-signed URL fails the same way every time.
    expect(fakeFetch).toHaveBeenCalledTimes(1);
    expect(error.message).toBe(
      `Error uploading static assets: Request failed with status code 403 Forbidden: PUT ${UNSIGNED_URL} — SignatureDoesNotMatch: The request signature we calculated does not match the signature you provided. Check your key and signing method.`,
    );
    expect(error.statusCode).toBe(403);
    expect(error.requestUrl).toBe(UNSIGNED_URL);
    expect(error.requestMethod).toBe("PUT");
    expect(error.cause).toBeUndefined();
    for (const secret of SECRETS) {
      expect(reported(error)).not.toContain(secret);
    }
  });

  it("stops at the caller's signal, in the wait between attempts too", async () => {
    answers(stall);
    const deadline = AbortSignal.timeout(100);
    const started = Date.now();

    await failure(
      putPresignedBody(UPLOAD, BODY, { timeout: 20, signal: deadline }),
    );

    // The first attempt times out at 20ms; the wait after it is 500ms.
    expect(Date.now() - started).toBeLessThan(450);
    expect(fakeFetch).toHaveBeenCalledTimes(1);
  });
});

describe("an asset's timeout, an attempt at a time", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  });

  it.each([
    ["a small file, about 30s", 1024, 30_016],
    ["a 2 MiB file, the time its size needs", 2 * 1024 * 1024, 62_000],
    ["a 10 MiB file, no more than 120s", 10 * 1024 * 1024, 120_000],
  ])("gives %s", async (_, size, timeout) => {
    answers(stall, stored);

    const done = putPresignedBody(UPLOAD, new Uint8Array(size));
    await vi.advanceTimersByTimeAsync(timeout - 1000);
    expect(fakeFetch).toHaveBeenCalledTimes(1);
    // Past the timeout, and the 500ms wait before the next attempt.
    await vi.advanceTimersByTimeAsync(1000 + 600);
    expect(fakeFetch).toHaveBeenCalledTimes(2);
    await done;
  });

  describe("a bucket upload to Cloudflare", () => {
    let dir: string;

    beforeEach(async () => {
      dir = await mkdtemp(join(tmpdir(), "b44-bucket-upload-"));
      await writeFile(join(dir, "app.js"), "app!");
    });

    afterEach(async () => {
      await rm(dir, { recursive: true, force: true });
    });

    it("retries an attempt that timed out", async () => {
      answers(stall, bucketCompleted);

      const done = uploadDeploymentAssets(
        {
          type: "cf",
          url: "https://cf.example/assets/upload",
          jwt: "fake-upload-session-jwt",
          buckets: [["hash-1"]],
        },
        {
          manifest: { "/app.js": { hash: "hash-1", size: 4 } },
          filesByHash: new Map([
            [
              "hash-1",
              {
                absolutePath: join(dir, "app.js"),
                hash: "hash-1",
                size: 4,
                contentType: "text/javascript",
              },
            ],
          ]),
        },
      );
      await untilAttempts(1);
      await vi.advanceTimersByTimeAsync(31_000);

      expect(await done).toBe("completion-jwt");
      expect(fakeFetch).toHaveBeenCalledTimes(2);
      expect(sent[1]?.url).toBe("https://cf.example/assets/upload?base64=true");
    });
  });
});
