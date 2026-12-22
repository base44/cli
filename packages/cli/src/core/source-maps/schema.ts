import { z } from "zod";

/**
 * A private source map the build left beside its output, never inside it. Stored
 * by the platform and never served, so it is no asset: it is named by the asset
 * it maps, and that asset is its whole address.
 */
export interface SourceMapArtifact {
  /** The deployed file it maps, relative to the folder it is served from, with
   * forward slashes and no leading "/". */
  bundle: string;
  /** Where the map is, relative to `.base44/source-maps/` — for messages. */
  file: string;
  absolutePath: string;
  size: number;
  /** A full `sha256:<hex>` over the map's bytes. */
  digest: string;
}

/** A map as both lanes declare it: by the file it maps, and nothing else. */
export interface DeclaredSourceMap {
  bundle: string;
  size: number;
  digest: string;
}

/**
 * A presigned PUT for one private source map, named by the bundle it maps. The
 * same shape on both lanes that take maps: a version's declare and a
 * deployment's create.
 */
export const SourceMapUploadSchema = z
  .object({
    bundle: z.string(),
    url: z.string(),
    content_type: z.string(),
    content_length: z.number(),
    checksum_sha256: z.string(),
    /** The app already has this map's bytes, so it needs no PUT. Only a
     * version's declare sends it; absent means false. */
    stored: z.boolean().optional().default(false),
  })
  .transform((upload) => ({
    bundle: upload.bundle,
    url: upload.url,
    contentType: upload.content_type,
    contentLength: upload.content_length,
    checksumSha256: upload.checksum_sha256,
    stored: upload.stored,
  }));

export type SourceMapUpload = z.infer<typeof SourceMapUploadSchema>;
