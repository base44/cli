import { workerEnvironment } from "./private-data-sources/runtime-environment";
import { type FetchBinding, hasFetch, isPrivateSource, targetHostname } from "./static-egress";

const PLATFORM_FETCH_BINDING_NAME = "BASE44_PLATFORM_FETCH";

let platformFetchInstalled = false;

// The untrusted namespace rewrites HEAD and drops Range even with no-store.
export function createPlatformFetch(
  originalFetch: typeof fetch,
  readEnvironment: () => Record<string, unknown>,
): typeof fetch {
  return async (input: RequestInfo | URL, init?: RequestInit) => {
    const env = readEnvironment();
    const binding = env[PLATFORM_FETCH_BINDING_NAME];
    if (!hasFetch(binding)) return originalFetch(input, init);

    // Classify and send the same request. HeadersInit can be a one-shot iterator.
    const request = new Request(input, init);
    if (request.method !== "HEAD" && !request.headers.has("range") && request.cache !== "no-store") {
      return originalFetch(request);
    }
    if (isPrivateSource(targetHostname(request), env)) return originalFetch(request);
    return platformFetch(binding, request);
  };
}

// A binding in follow mode can forward cookies and custom headers across origins.
// Keep each hop on the original route and never replay a consumed upload.
async function platformFetch(binding: FetchBinding, request: Request): Promise<Response> {
  for (let hops = 0; ; hops++) {
    const response = await binding.fetch(request, { redirect: "manual" });
    if (request.redirect === "manual" || ![301, 302, 303, 307, 308].includes(response.status)) {
      return response;
    }
    const location = response.headers.get("location");
    if (location === null && request.redirect !== "error") return response;
    await response.body?.cancel();
    if (request.redirect === "error" || hops === 20 || location === null) {
      throw new TypeError("Fetch redirect refused");
    }
    const next = new URL(location, request.url);
    if (next.origin !== new URL(request.url).origin || next.username || next.password) {
      throw new TypeError("Cross-origin fetch redirect refused");
    }
    const toGet = (response.status === 303 && request.method !== "HEAD") ||
      ((response.status === 301 || response.status === 302) && request.method === "POST");
    if (!toGet && request.body) throw new TypeError("Cannot replay a streaming request");
    const headers = new Headers(request.headers);
    if (toGet) {
      for (const name of ["content-type", "content-length", "content-encoding", "content-language", "content-location"]) {
        headers.delete(name);
      }
    }
    request = new Request(next, { method: toGet ? "GET" : request.method, headers, signal: request.signal });
  }
}

export function installPlatformFetch(): void {
  if (platformFetchInstalled) return;

  globalThis.fetch = createPlatformFetch(
    globalThis.fetch.bind(globalThis),
    workerEnvironment,
  );
  platformFetchInstalled = true;
}
