import { hyperdriveSource } from "./hyperdrive";

export function mysql(name: unknown) {
  return hyperdriveSource(name, "mysql");
}
