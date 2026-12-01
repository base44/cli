import { z } from "zod";

export const UploadedComponentSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    description: z.string().nullish(),
    source_file_url: z.string(),
    preview_image_url: z.string().nullish(),
  })
  .transform((data) => ({
    id: data.id,
    name: data.name,
    description: data.description ?? "",
    sourceFileUrl: data.source_file_url,
    previewImageUrl: data.preview_image_url || undefined,
  }));

export type UploadedComponent = z.infer<typeof UploadedComponentSchema>;

export const ComponentErrorEnvelopeSchema = z.object({
  error: z.object({
    code: z.string().optional(),
    message: z.string().optional(),
  }),
});
