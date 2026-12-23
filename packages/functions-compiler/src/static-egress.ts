import { getRuntimeManifest } from "base44:private-data-sources/runtime-manifest-store";
import { workerEnvironment } from "./private-data-sources/runtime-environment";
import { STATIC_EGRESS_ARTIFACT_MARKER } from "./static-egress-marker";

export { STATIC_EGRESS_ARTIFACT_MARKER };

const STATIC_EGRESS_BINDING_NAME = "STATIC_EGRESS";
const PRIVATE_DATA_SOURCES_MANIFEST_ENV = "BASE44_PRIVATE_DATA_SOURCES";
const STATIC_EGRESS_EXCLUDED_HOSTS_ENV = "BASE44_STATIC_EGRESS_EXCLUDED_HOSTS";
const STATIC_EGRESS_ENABLED_ENV = "BASE44_STATIC_EGRESS_ENABLED";

const STATIC_EGRESS_DIAGNOSTIC_LIMIT = 5;

export interface FetchBinding {
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
}

let staticEgressFetchInstalled = false;
let staticEgressDiagnosticCount = 0;

type StaticEgressRoute = "dedicated" | "excluded" | "fallback";

function inputKind(input: RequestInfo | URL): "string" | "url" | "request" {
  if (typeof input === "string") return "string";
  return input instanceof URL ? "url" : "request";
}

function logStaticEgressDecision(
  route: StaticEgressRoute,
  input: RequestInfo | URL,
  binding: unknown,
  enableSecret: unknown,
): void {
  if (staticEgressDiagnosticCount >= STATIC_EGRESS_DIAGNOSTIC_LIMIT) return;
  staticEgressDiagnosticCount += 1;
  console.log(JSON.stringify({
    b44_diagnostic: "static_egress",
    diagnostic_version: STATIC_EGRESS_ARTIFACT_MARKER,
    event: "fetch_route",
    route,
    input_kind: inputKind(input),
    binding_present: binding !== undefined,
    binding_type: typeof binding,
    enable_secret_present: enableSecret !== undefined,
    enable_secret_enabled: isEnabled(enableSecret),
    binding_fetch_type:
      binding !== null && typeof binding === "object"
        ? typeof (binding as { fetch?: unknown }).fetch
        : "undefined",
  }));
}

export function hasFetch(value: unknown): value is FetchBinding {
  return (
    value !== null &&
    typeof value === "object" &&
    typeof (value as { fetch?: unknown }).fetch === "function"
  );
}

function isEnabled(value: unknown): boolean {
  return value === "1";
}

// The activation manifest can contain credentials. Never hand it to app-patched
// JSON.parse or array methods when checking a destination.
const parseManifest = JSON.parse;
const isArray = Array.isArray;

export function isPrivateSource(hostname: string | null, env: Record<string, unknown>): boolean {
  const raw = getRuntimeManifest() ?? env[PRIVATE_DATA_SOURCES_MANIFEST_ENV];
  if (typeof raw !== "string" || !raw) return false;
  try {
    const entries: unknown = parseManifest(raw);
    if (!isArray(entries)) return false;
    for (let i = 0; i < entries.length; i++) {
      const host = entries[i]?.host;
      if (typeof host === "string" && privateSourceHostname(host) === hostname) return true;
    }
    return false;
  } catch {
    return false;
  }
}

// Manifest hosts can be Unicode or uncompressed IPv6. Match the URL parser used by fetch.
function privateSourceHostname(host: string): string {
  const authority = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  try {
    return normalizeHostname(new URL(`https://${authority}`).hostname);
  } catch {
    return normalizeHostname(host);
  }
}

function configuredExcludedHosts(raw: unknown): Set<string> {
  if (typeof raw !== "string" || !raw) return new Set();
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    return new Set(
      parsed.flatMap((host) =>
        typeof host === "string" && host ? [normalizeHostname(host)] : [],
      ),
    );
  } catch {
    return new Set();
  }
}

function normalizeHostname(host: string): string {
  return host.toLowerCase().replace(/^\[(.*)\]$/, "$1").replace(/\.$/, "");
}

export function targetHostname(input: RequestInfo | URL): string | null {
  try {
    const raw =
      input instanceof URL
        ? input.href
        : typeof input === "string"
          ? input
          : input.url;
    return normalizeHostname(new URL(raw).hostname);
  } catch {
    return null;
  }
}

function isExcludedHostname(
  hostname: string,
  excludedHosts: ReadonlySet<string>,
): boolean {
  for (const excludedHost of excludedHosts) {
    if (excludedHost.startsWith(".")) {
      const apex = excludedHost.slice(1);
      if (apex && (hostname === apex || hostname.endsWith(excludedHost))) {
        return true;
      }
    } else if (hostname === excludedHost) {
      return true;
    }
  }
  return false;
}

export function createRequestScopedStaticEgressFetch(
  originalFetch: typeof fetch,
  readEnvironment: () => Record<string, unknown>,
): typeof fetch {
  return (input: RequestInfo | URL, init?: RequestInit) => {
    const env = readEnvironment();
    const binding = env[STATIC_EGRESS_BINDING_NAME];
    const enableSecret = env[STATIC_EGRESS_ENABLED_ENV];
    if (!hasFetch(binding) || !isEnabled(enableSecret)) {
      if (
        binding !== undefined ||
        enableSecret !== undefined ||
        typeof env[STATIC_EGRESS_EXCLUDED_HOSTS_ENV] === "string"
      ) {
        logStaticEgressDecision("fallback", input, binding, enableSecret);
      }
      return originalFetch(input, init);
    }

    const excludedHosts = configuredExcludedHosts(env[STATIC_EGRESS_EXCLUDED_HOSTS_ENV]);
    // A leading dot excludes both the apps-domain apex and its subdomains.
    // Per-request custom-domain Base44-Api-Url values cannot be represented by
    // the static workspace binding and continue through dedicated egress.
    const hostname = targetHostname(input);
    if (hostname !== null && (isExcludedHostname(hostname, excludedHosts) || isPrivateSource(hostname, env))) {
      logStaticEgressDecision("excluded", input, binding, enableSecret);
      return originalFetch(input, init);
    }
    logStaticEgressDecision("dedicated", input, binding, enableSecret);
    return binding.fetch(input, init);
  };
}

export function installStaticEgressFetch(): void {
  if (staticEgressFetchInstalled) return;

  globalThis.fetch = createRequestScopedStaticEgressFetch(
    globalThis.fetch.bind(globalThis),
    workerEnvironment,
  );
  staticEgressFetchInstalled = true;
}
