// Stands in for `cloudflare:sockets` in compiled code (see esbuild/private-data-sources-virtual.ts):
// a connect() to a host a private data source registered goes to that source's route; any other
// address reaches the real cloudflare:sockets unchanged.
import { connect as cloudflareConnect } from "cloudflare:sockets";

import { privateNodeNetRoute } from "./node-net-adapter";

function target(address: unknown): { hostname: string; port: number } | null {
  if (typeof address === "string") {
    const at = address.lastIndexOf(":");
    return at > 0 ? { hostname: address.slice(0, at), port: Number(address.slice(at + 1)) } : null;
  }
  const { hostname, port } = (address ?? {}) as { hostname?: unknown; port?: unknown };
  return typeof hostname === "string" ? { hostname, port: Number(port) } : null;
}

export function connect(address: unknown, options?: unknown) {
  const destination = target(address);
  const route = destination && privateNodeNetRoute(destination.hostname, destination.port);
  return route ? route.connect() : cloudflareConnect(address as never, options as never);
}
