import { describe, expect, it, vi } from "vitest";

import { createPlatformFetch } from "../src/platform-fetch";
import { setRuntimeManifest } from "../src/private-data-sources/runtime-manifest-store";
import { createRequestScopedStaticEgressFetch } from "../src/static-egress";

function routed(env: Record<string, unknown> = {}) {
  const ordinaryFetch = vi
    .fn<typeof fetch>()
    .mockImplementation(async () => new Response("ordinary"));
  const platformBindingFetch = vi
    .fn()
    .mockImplementation(async () => new Response("platform"));
  const routedFetch = createPlatformFetch(ordinaryFetch, () => ({
    BASE44_PLATFORM_FETCH: { fetch: platformBindingFetch },
    ...env,
  }));
  return { routedFetch, ordinaryFetch, platformBindingFetch };
}

const URL_BIN = "https://bucket.example.com/file.bin";

describe("createPlatformFetch", () => {
  it.each<[string, RequestInfo | URL, RequestInit | undefined]>([
    ["a HEAD in init", URL_BIN, { method: "HEAD" }],
    ["a lower-case head", new URL(URL_BIN), { method: "head" }],
    ["a HEAD Request", new Request(URL_BIN, { method: "HEAD" }), undefined],
    ["a Range header in init", URL_BIN, { headers: { Range: "bytes=0-9" } }],
    [
      "a Range header on the Request",
      new Request(URL_BIN, { headers: { range: "bytes=0-9" } }),
      undefined,
    ],
    ["cache no-store in init", URL_BIN, { cache: "no-store" }],
    [
      "cache no-store on the Request",
      new Request(URL_BIN, { cache: "no-store" }),
      undefined,
    ],
  ])("sends %s to the platform binding", async (_, input, init) => {
    const { routedFetch, ordinaryFetch } = routed();

    expect(await (await routedFetch(input, init)).text()).toBe("platform");
    expect(ordinaryFetch).not.toHaveBeenCalled();
  });

  it.each<[string, RequestInfo | URL, RequestInit | undefined]>([
    ["a plain GET", URL_BIN, undefined],
    ["a POST", URL_BIN, { method: "POST", body: "x" }],
    ["init headers that replace a ranged Request's", new Request(URL_BIN, { headers: { Range: "bytes=0-9" } }), { headers: { Accept: "*/*" } }],
    ["an init method that replaces a HEAD Request's", new Request(URL_BIN, { method: "HEAD" }), { method: "GET" }],
  ])("keeps %s on the global fetch", async (_, input, init) => {
    const { routedFetch, platformBindingFetch } = routed();

    expect(await (await routedFetch(input, init)).text()).toBe("ordinary");
    expect(platformBindingFetch).not.toHaveBeenCalled();
  });

  it.each([true, false])("forwards one-shot headers intact (ranged=%s)", async (ranged) => {
    const echo = (via: string) => async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Request(input, init).headers;
      return Response.json([via, headers.get("authorization"), headers.get("range")]);
    };
    const outbound = createPlatformFetch(echo("native"), () => ({
      BASE44_PLATFORM_FETCH: { fetch: echo("platform") },
    }));
    const headers = new Headers({ Authorization: "fixture" });
    if (ranged) headers.set("Range", "bytes=0-9");

    const response = await outbound(URL_BIN, { headers: headers.entries() as unknown as HeadersInit });
    expect(await response.json()).toEqual([
      ranged ? "platform" : "native", "fixture", ranged ? "bytes=0-9" : null,
    ]);
  });

  it.each([
    ["BUCKET.example.com.", URL_BIN],
    ["2001:0db8:0000:0:0:0:0:0001", "https://[2001:db8::1]/file.bin"],
    ["münchen.example", "https://xn--mnchen-3ya.example/file.bin"],
  ])("keeps private source %s off both forwarding bindings", async (host, url) => {
    const env = { BASE44_PRIVATE_DATA_SOURCES: JSON.stringify([{ host }]) };
    const { routedFetch } = routed(env);
    const outbound = createRequestScopedStaticEgressFetch(routedFetch, () => ({
      ...env, STATIC_EGRESS: { fetch: async () => new Response("dedicated") },
      BASE44_STATIC_EGRESS_ENABLED: "1",
    }));
    expect(await (await outbound(url, { method: "HEAD" })).text()).toBe("ordinary");
    expect(await (await routedFetch(url, { headers: { Range: "bytes=1-3" } })).text()).toBe("ordinary");
  });

  it("does not pass the activated private source manifest to app code or route the host through either binding", async () => {
    const { routedFetch } = routed();
    const outbound = createRequestScopedStaticEgressFetch(routedFetch, () => ({
      STATIC_EGRESS: { fetch: async () => new Response("dedicated") },
      BASE44_STATIC_EGRESS_ENABLED: "1",
    }));
    const manifest = '[{"host":"bucket.example.com","password":"fixture-only"}]';
    setRuntimeManifest(manifest);
    const parse = vi.spyOn(JSON, "parse");
    try {
      expect(await (await outbound(URL_BIN, { method: "HEAD" })).text()).toBe("ordinary");
      expect(parse).not.toHaveBeenCalledWith(manifest);
    } finally {
      parse.mockRestore();
      setRuntimeManifest(undefined);
    }
  });

  it("follows a relative redirect with the original range and never forwards credentials across origins", async () => {
    const seen: string[] = [];
    const outbound = createPlatformFetch(fetch, () => ({
      BASE44_PLATFORM_FETCH: {
        async fetch(input: RequestInfo | URL, init?: RequestInit) {
          const request = new Request(input, init);
          seen.push(request.url);
          expect(request.redirect).toBe("manual");
          expect(request.headers.get("range")).toBe("bytes=0-9");
          expect(request.headers.get("cookie")).toBe("test");
          return new Response(null, {
            status: 307,
            headers: { location: seen.length === 1 ? "/next" : "https://other.example/" },
          });
        },
      },
    }));
    await expect(outbound(URL_BIN, { headers: { Range: "bytes=0-9", Cookie: "test" } }))
      .rejects.toThrow(TypeError);
    expect(seen).toEqual([URL_BIN, "https://bucket.example.com/next"]);
  });

  it("uses the global fetch when the Worker has no platform binding", async () => {
    const ordinaryFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response("ordinary"));
    const routedFetch = createPlatformFetch(ordinaryFetch, () => ({}));

    await routedFetch(URL_BIN, { method: "HEAD" });
    expect(ordinaryFetch).toHaveBeenCalledWith(URL_BIN, { method: "HEAD" });
  });

  it("rejects malformed headers without sending a partial request", async () => {
    const { routedFetch, ordinaryFetch, platformBindingFetch } = routed();
    const init = { headers: { "bad header": "x" } };

    await expect(routedFetch(URL_BIN, init)).rejects.toThrow(TypeError);
    expect(ordinaryFetch).not.toHaveBeenCalled();
    expect(platformBindingFetch).not.toHaveBeenCalled();
  });

  it("leaves dedicated static egress in charge of the requests it takes", async () => {
    const { routedFetch: platformFetch, platformBindingFetch } = routed();
    const egressFetch = vi.fn().mockResolvedValue(new Response("dedicated"));
    const outbound = createRequestScopedStaticEgressFetch(platformFetch, () => ({
      STATIC_EGRESS: { fetch: egressFetch },
      BASE44_STATIC_EGRESS_ENABLED: "1",
      BASE44_STATIC_EGRESS_EXCLUDED_HOSTS: JSON.stringify([".base44.app"]),
    }));

    expect(await (await outbound(URL_BIN, { method: "HEAD" })).text()).toBe(
      "dedicated",
    );
    expect(
      await (
        await outbound("https://my-app.base44.app/file.bin", { method: "HEAD" })
      ).text(),
    ).toBe("platform");
    expect(egressFetch).toHaveBeenCalledTimes(1);
    expect(platformBindingFetch).toHaveBeenCalledTimes(1);
  });
});
