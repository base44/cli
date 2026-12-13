import { hyperdriveSource } from "./hyperdrive";

export function mariadb(name: unknown) {
  return hyperdriveSource(name, "mariadb");
}
