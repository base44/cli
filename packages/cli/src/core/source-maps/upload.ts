import { readFile, stat } from "node:fs/promises";
import pMap from "p-map";
import { putPresignedBody } from "@/core/site/upload.js";
import type {
  DeclaredSourceMap,
  SourceMapArtifact,
  SourceMapUpload,
} from "@/core/source-maps/schema.js";

/**
 * How long all of a build's maps may take to upload, together. Maps go up after
 * everything the build needs and before it is finalized, so a slow pipe spends
 * this budget rather than the build's own: past it the rest are dropped, and the
 * build finalizes without them.
 */
const SOURCE_MAP_UPLOAD_DEADLINE_MS = 60_000;

/** Per attempt — an asset's, up to 120s, would let one stalled map eat the deadline. */
const PUT_TIMEOUT_MS = 30_000;

/** A map is addressed by the asset it maps, and carries nothing else. */
export function declaredSourceMap({
  bundle,
  size,
  digest,
}: SourceMapArtifact): DeclaredSourceMap {
  return { bundle, size, digest };
}

/** A declared map and the PUT the server signed for it. */
interface SourceMapPut {
  upload: SourceMapUpload;
  map: SourceMapArtifact;
}

/**
 * Each signed upload with the map it was signed for, paired by BUNDLE, which is
 * a map's whole address. Says nothing: why a map was left out depends on the
 * lane, so each lane words its own warnings from `leftOut` and `undeclared`.
 *
 * A map the server marks `stored` is paired but not put: the platform already
 * has its bytes, so it was accepted, not left out.
 */
export function pairSourceMapUploads(
  maps: SourceMapArtifact[] | undefined,
  uploads: SourceMapUpload[],
): {
  /** The maps to upload. */
  puts: SourceMapPut[];
  /** Declared maps the server signed, and already has: paired, never put. */
  stored: SourceMapPut[];
  /** Declared maps the server signed no upload for. */
  leftOut: number;
  /** Bundles the server signed an upload for that no declared map names. */
  undeclared: string[];
} {
  const mapsByBundle = new Map((maps ?? []).map((map) => [map.bundle, map]));
  const undeclared: string[] = [];
  const stored: SourceMapPut[] = [];
  const puts = uploads.flatMap((upload) => {
    const map = mapsByBundle.get(upload.bundle);
    if (!map) {
      undeclared.push(upload.bundle);
      return [];
    }
    // Once each: a repeated bundle would PUT the same bytes twice.
    mapsByBundle.delete(upload.bundle);
    if (upload.stored) {
      stored.push({ upload, map });
      return [];
    }
    return [{ upload, map }];
  });
  return {
    puts,
    stored,
    leftOut: (maps?.length ?? 0) - puts.length - stored.length,
    undeclared,
  };
}

/** The server's mistake, never a reason to refuse a build. */
export function undeclaredSourceMapsWarning(bundles: string[]): string {
  return `The server signed source map uploads for ${bundles.join(", ")}, but no map was declared for them; skipping them.`;
}

/**
 * PUT each paired map to its URL, with the signed type, length and checksum,
 * and resolve how many landed. Never throws: the platform records a map that
 * never landed as omitted, and the app it maps is complete without it. A map
 * that fails is a warning; maps still going at the deadline are dropped, with
 * one warning for all of them.
 */
export async function uploadSourceMaps(
  puts: SourceMapPut[],
  options: {
    concurrency: number;
    deadlineMs?: number;
    onWarning?: (message: string) => void;
    /** Each map that landed, so a progress count never claims a missing one. */
    onUploaded?: (put: SourceMapPut) => void;
  },
): Promise<number> {
  const { deadlineMs = SOURCE_MAP_UPLOAD_DEADLINE_MS, onWarning } = options;
  if (puts.length === 0) return 0;

  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), deadlineMs);
  let landed = 0;
  let dropped = 0;
  try {
    await pMap(
      puts,
      async (put) => {
        const outcome = await putSourceMap(put, deadline.signal);
        if (outcome === "landed") {
          landed++;
          options.onUploaded?.(put);
        } else if (outcome === "dropped") {
          dropped++;
        } else {
          onWarning?.(
            `Source map ${put.map.file} did not upload, so there is none for ${put.map.bundle}: ${outcome.failed}`,
          );
        }
      },
      { concurrency: options.concurrency },
    );
  } finally {
    clearTimeout(timer);
  }

  if (dropped > 0) {
    onWarning?.(
      `Stopped uploading source maps after ${Math.round(deadlineMs / 1000)}s so they would not hold the build up: ${dropped} of ${puts.length} did not upload, so their bundles have no map.`,
    );
  }
  return landed;
}

async function putSourceMap(
  { upload, map }: SourceMapPut,
  signal: AbortSignal,
): Promise<"landed" | "dropped" | { failed: string }> {
  if (signal.aborted) return "dropped";
  try {
    // The length is signed in, so a map rewritten since it was hashed would be
    // refused anyway: checked before the map is read, and not sent at all.
    const { size } = await stat(map.absolutePath);
    if (size !== upload.contentLength) {
      return {
        failed: `it is ${size} bytes now, but ${upload.contentLength} were declared.`,
      };
    }
    const body = new Uint8Array(await readFile(map.absolutePath));
    await putPresignedBody({ ...upload, path: map.bundle }, body, {
      what: "uploading a source map",
      signal,
      timeout: PUT_TIMEOUT_MS,
    });
    return "landed";
  } catch (error) {
    if (signal.aborted) return "dropped";
    return { failed: error instanceof Error ? error.message : String(error) };
  }
}
