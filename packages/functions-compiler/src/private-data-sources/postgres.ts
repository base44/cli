import { hyperdriveSource } from "./hyperdrive";

export function postgres(name: unknown) {
  return hyperdriveSource(name, "postgres");
}
