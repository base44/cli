import { gatewayHyperdriveBinding, pdsCapability } from "./gateway";
import {
  findPrivateDataSource,
  privateDataSourceBinding,
  privateDataSourceReference,
} from "./manifest";
import { workerEnvironment } from "./runtime-environment";
import type { PrivateDataSourceManifestEntry } from "./types";

// A binding deployed on this Worker wins, so an app deployed before its workspace moved to the
// gateway keeps working; with none and a gateway capability, the gateway serves the source.
function deployedEntry(entry: PrivateDataSourceManifestEntry) {
  const current = findPrivateDataSource(entry.name, entry.type);
  return current?.bindingName && workerEnvironment()[current.bindingName] ? current : undefined;
}

function hyperdriveBinding(entry: PrivateDataSourceManifestEntry): Record<string, unknown> {
  const capability = pdsCapability();
  if (capability && !deployedEntry(entry)) return gatewayHyperdriveBinding(entry, capability);
  return privateDataSourceBinding(entry) as Record<string, unknown>;
}

function hyperdriveReference(name: unknown, type: string): PrivateDataSourceManifestEntry {
  if (pdsCapability() && !findPrivateDataSource(name, type)) return { name: String(name ?? ""), type };
  return privateDataSourceReference(name, type);
}

export function buildHyperdrivePrivateDataSource(entry: PrivateDataSourceManifestEntry) {
  const binding = () => hyperdriveBinding(entry);
  return Object.freeze({
    name: entry.name,
    type: entry.type,
    get bindingName() {
      return deployedEntry(entry)?.bindingName;
    },
    get connectionString() {
      return binding().connectionString;
    },
    get host() {
      return binding().host;
    },
    get port() {
      return binding().port;
    },
    get user() {
      return binding().user;
    },
    get username() {
      return binding().user;
    },
    get password() {
      return binding().password;
    },
    get database() {
      return binding().database;
    },
    get binding() {
      return binding();
    },
  });
}

export function hyperdrive(name: unknown) {
  return buildHyperdrivePrivateDataSource(hyperdriveReference(name, "hyperdrive"));
}

export function hyperdriveSource(name: unknown, type: "postgres" | "mysql" | "mariadb") {
  return buildHyperdrivePrivateDataSource(hyperdriveReference(name, type));
}
