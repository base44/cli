import { currentWorkerRuntimeContext } from "base44:internal/runtime-context";

/**
 * Longest pause after one refusal. Kept short because Retry-After can point past the moment
 * a slot frees up: one probe every few seconds costs little and loses no accepted requests.
 */
const MAX_PAUSE_MS = 5_000;
/** Shortest local refusal, so a retry loop can't spin. */
const MIN_REFUSAL_MS = 50;

/** Base44 API routes whose limit depends only on the caller and the route, never on the body. */
const GUARDED_ROUTE =
  /^\/api\/(?:apps\/([^/]+)\/)?(entities|functions|integration-endpoints)\/([^/]+)(.*)$/;
const FUNCTION_ROUTE = /^\/api\/(?:apps\/[^/]+\/)?functions\//;
const RECORD_ID = /\/[0-9a-f]{24}(?=\/|$)/gi;

const NativeResponse = Response;

interface Pause {
  until: number;
  /** How long the platform took to refuse. */
  tookMs: number;
  status: number;
  headers: [string, string][];
  body: string;
}

// Keyed by the invocation: a warm isolate serves many visitors, each with their own limits.
const pausesByInvocation = new WeakMap<object, Map<string, Pause>>();

/**
 * The route and caller a request counts against, or null for one that is never paused. Entity
 * names and record ids are folded together because they share a limit; every other path segment
 * stays literal, so an unknown route is never paused by another one. `User` and distinct reads
 * have limits of their own.
 */
function routeKey(input: RequestInfo | URL, init?: RequestInit): string | null {
  const request = input instanceof Request ? input : null;
  let url: URL;
  try {
    url = new URL(request ? request.url : String(input));
  } catch {
    return null;
  }
  const match = GUARDED_ROUTE.exec(url.pathname);
  if (!match) return null;
  const [, app, area, name, rest] = match;
  const headers = new Headers(init?.headers ?? request?.headers);
  return [
    init?.method ?? request?.method ?? "GET",
    url.origin,
    app,
    area,
    area === "entities" && name !== "User" ? ":entity" : name,
    rest.replace(RECORD_ID, "/:id"),
    url.searchParams.has("distinct"),
    // A cursor can continue a distinct read without saying so.
    url.searchParams.has("cursor"),
    headers.get("Authorization"),
    headers.get("api_key"),
    headers.get("X-App-Id"),
    headers.get("on-behalf-of"),
  ].join("|");
}

/**
 * Whether the platform's own limiter refused this route. An invoked function can answer 429 too, or
 * pass on a refusal it got itself, which says nothing about the next call to that function.
 */
function isPlatformRefusal(
  input: RequestInfo | URL,
  response: Response,
): boolean {
  const limit = response.headers.get("x-ratelimit-name");
  if (response.status !== 429 || !limit) return false;
  const url = new URL(input instanceof Request ? input.url : String(input));
  return (
    !FUNCTION_ROUTE.test(url.pathname) || limit === "backend_function_trigger"
  );
}

/**
 * Stops a function run from calling a Base44 route again right after the platform refused it for
 * going over a rate limit: for a moment, the same calls get the platform's own refusal without
 * leaving the Worker. It sits under `fetch`, so it covers every SDK version a function pins.
 */
export function pauseRefusedRoutes(
  send: typeof fetch,
  currentInvocation: () => object | undefined = currentWorkerRuntimeContext,
): typeof fetch {
  return async (input, init) => {
    const invocation = currentInvocation();
    const key = invocation && routeKey(input as RequestInfo | URL, init);
    if (!invocation || !key) return send(input, init);

    const pause = pausesByInvocation.get(invocation)?.get(key);
    if (pause && Date.now() < pause.until) {
      // As slow as the platform's own refusal: a loop that skips failures would otherwise run
      // through its items before the limit frees up, and save fewer of them.
      await new Promise((resolve) => setTimeout(resolve, pause.tookMs));
      return new NativeResponse(pause.body, {
        status: pause.status,
        headers: pause.headers,
      });
    }

    const sentAt = Date.now();
    const response = await send(input, init);
    if (isPlatformRefusal(input as RequestInfo | URL, response)) {
      // Retry-After is rounded up, so wait a second less than it says.
      const waitMs = (Number(response.headers.get("retry-after")) - 1) * 1000;
      if (waitMs > 0) {
        const tookMs = Math.min(
          Math.max(Date.now() - sentAt, MIN_REFUSAL_MS),
          MAX_PAUSE_MS,
        );
        const body = await response.clone().text();
        const pauses =
          pausesByInvocation.get(invocation) ?? new Map<string, Pause>();
        pauses.set(key, {
          until: Date.now() + Math.min(waitMs, MAX_PAUSE_MS),
          tookMs,
          status: response.status,
          headers: [...response.headers],
          body,
        });
        pausesByInvocation.set(invocation, pauses);
      }
    }
    return response;
  };
}
