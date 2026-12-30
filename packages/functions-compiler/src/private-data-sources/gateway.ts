import { normalizePrivateDataSourceKey } from "./manifest";
import { installPrivateNodeNetAdapter, registerPrivateNodeNetRoute } from "./node-net-adapter";
import { currentWorkerRuntimeContext } from "./runtime-environment";
import type { PrivateDataSourceManifestEntry } from "./types";

// When the workspace serves its sources through a PDS gateway, the dispatcher hands the app a
// capability in ctx.props instead of per-app bindings. A source reached that way needs nothing on
// the app: its connection string names a virtual host that the node:net and cloudflare:sockets
// shims send to the capability, and the gateway logs in with its own Hyperdrive binding.
interface PdsCapability {
  connect(address: string): unknown;
}

const DEFAULT_PORTS: Record<string, number> = { postgres: 5432, mysql: 3306, mariadb: 3306 };
// Placeholders: the gateway discards them and logs in with the binding's own credentials.
const PLACEHOLDER_USER = "base44";
const PLACEHOLDER_PASSWORD = "base44";
const PLACEHOLDER_DATABASE = "default";

export function pdsCapability(): PdsCapability | undefined {
  const props = currentWorkerRuntimeContext()?.props as { PDS?: PdsCapability } | undefined;
  return typeof props?.PDS?.connect === "function" ? props.PDS : undefined;
}

export function gatewayHost(name: unknown): string {
  return `base44-private-${normalizePrivateDataSourceKey(name)}`;
}

// The binding a Hyperdrive helper reads when its source is served by the gateway.
export function gatewayHyperdriveBinding(entry: PrivateDataSourceManifestEntry, capability: PdsCapability) {
  const type = entry.type ?? "postgres";
  const key = normalizePrivateDataSourceKey(entry.name);
  const host = gatewayHost(entry.name);
  const port = DEFAULT_PORTS[type] ?? 5432;
  installPrivateNodeNetAdapter();
  registerPrivateNodeNetRoute(host, port, {
    label: `private data source "${entry.name}"`,
    // The generic hyperdrive() helper doesn't know its engine; the gateway then serves whichever it is.
    connect: () => capability.connect(`${key}.${type === "hyperdrive" ? "any" : type}:${port}`),
  });
  const scheme = type === "postgres" ? "postgresql" : "mysql";
  return {
    host,
    port,
    user: PLACEHOLDER_USER,
    password: PLACEHOLDER_PASSWORD,
    database: PLACEHOLDER_DATABASE,
    connectionString: `${scheme}://${PLACEHOLDER_USER}:${PLACEHOLDER_PASSWORD}@${host}:${port}/${PLACEHOLDER_DATABASE}`,
  };
}
