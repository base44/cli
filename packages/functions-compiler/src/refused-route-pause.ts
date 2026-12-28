import { currentWorkerRuntimeContext } from "base44:internal/runtime-context";

const MAX_PAUSE_MS = 5_000;
const MIN_REFUSAL_MS = 50;

const GUARDED_ROUTE =
  /^\/api\/(?:apps\/([^/]+)\/)?(entities|functions|integration-endpoints)\/([^/]+)(.*)$/;
const FUNCTION_ROUTE = /^\/api\/(?:apps\/[^/]+\/)?functions\//;
const RECORD_ID = /\/[0-9a-f]{24}(?=\/|$)/gi;

const NativeResponse = Response;

interface Pause {
  until: number;
  tookMs: number;
  status: number;
  headers: [string, string][];
  body: string;
}

const pausesByInvocation = new WeakMap<object, Map<string, Pause>>();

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
    url.searchParams.has("cursor"),
    headers.get("Authorization"),
    headers.get("api_key"),
    headers.get("X-App-Id"),
    headers.get("on-behalf-of"),
  ].join("|");
}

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
      // As slow as a real refusal, or a loop that skips failures would save fewer records.
      await new Promise((resolve) => setTimeout(resolve, pause.tookMs));
      return new NativeResponse(pause.body, {
        status: pause.status,
        headers: pause.headers,
      });
    }

    const sentAt = Date.now();
    const response = await send(input, init);
    if (isPlatformRefusal(input as RequestInfo | URL, response)) {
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
