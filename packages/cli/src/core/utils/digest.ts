import type { Hash } from "node:crypto";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";

/** Stream a file through a hash, so a large one never lands in memory whole. */
export async function hashFileInto(
  hash: Hash,
  absolutePath: string,
): Promise<Hash> {
  for await (const chunk of createReadStream(absolutePath)) {
    hash.update(chunk);
  }
  return hash;
}

/**
 * A full sha256 over a file's bytes, streamed so a large file is never read
 * whole: what a version's files and every private source map are declared
 * with. Deliberately not the deployments lane's `hashAsset`, which is salted
 * and truncated — the two values must never become one.
 */
export async function digestFile(absolutePath: string): Promise<string> {
  const hash = await hashFileInto(createHash("sha256"), absolutePath);
  return `sha256:${hash.digest("hex")}`;
}
