import { currentWorkerRuntimeContext } from "base44:internal/runtime-context";

const MAX_PAUSE_MS = 5_000;
const MIN_REFUSAL_MS = 50;

const GUARDED_ROUTE =
  /^\/api\/apps\/([0-9a-f]{24})\/(entities|functions|integration-endpoints)\/([^/]+)(.*)$/i;
const FUNCTION_ROUTE = /^\/api\/apps\/[0-9a-f]{24}\/functions\//i;
const RECORD_ID = /\/[0-9a-f]{24}(?=\/|$)/gi;

const NativeResponse = Response;

interface Pause {
  until: number;
  tookMs: number;
  status: number;
  headers: [string, string][];
  body: ArrayBuffer;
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
    url.searchParams.get("cursor"),
    url.searchParams.get("api_key"),
    headers.get("Authorization"),
    headers.get("api_key"),
    headers.get("Cookie"),
    headers.get("on-behalf-of"),
  ].join("|");
}

function pauseMs(input: RequestInfo | URL, response: Response): number {
  if (response.status !== 429) return 0;
  const fromPlatform = response.headers.has("x-ratelimit-name");
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (!fromPlatform && !FUNCTION_ROUTE.test(url.pathname)) return 0;
  const retryAfter = response.headers.get("retry-after") ?? "";
  const seconds = Number(retryAfter);
  const ms = Number.isNaN(seconds)
    ? Date.parse(retryAfter) - Date.now()
    : (fromPlatform ? seconds - 1 : seconds) * 1000;
  return Math.min(ms, MAX_PAUSE_MS);
}

function wait(ms: number, signal?: AbortSignal | null): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const abort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", abort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", abort, { once: true });
  });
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
      await wait(
        pause.tookMs,
        init?.signal ?? (input instanceof Request ? input.signal : null),
      );
      return new NativeResponse(pause.body, {
        status: pause.status,
        headers: pause.headers,
      });
    }

    const sentAt = Date.now();
    const response = await send(input, init);
    const waitMs = pauseMs(input as RequestInfo | URL, response);
    if (waitMs > 0) {
      const tookMs = Math.min(
        Math.max(Date.now() - sentAt, MIN_REFUSAL_MS),
        MAX_PAUSE_MS,
      );
      const body = await response.clone().arrayBuffer();
      const pauses =
        pausesByInvocation.get(invocation) ?? new Map<string, Pause>();
      pauses.set(key, {
        until: Date.now() + waitMs,
        tookMs,
        status: response.status,
        headers: [...response.headers],
        body,
      });
      pausesByInvocation.set(invocation, pauses);
    }
    return response;
  };
}
