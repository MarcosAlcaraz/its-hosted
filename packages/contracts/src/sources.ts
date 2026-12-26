import { z } from 'zod';

/** The only media type `POST /v1/sources` accepts: a gzip-compressed tar. */
export const SOURCE_MEDIA_TYPE = 'application/gzip';

export const SourceIdSchema = z.string().regex(/^src_[0-9a-f]{32}$/);

/** An uploaded project folder, extracted on the server. Removed after 24 hours without use. */
export const SourceSchema = z.object({
  id: SourceIdSchema,
  /** `sha256:<hex>` of the uploaded archive, as the packer reports it. */
  digest: z.string().regex(/^sha256:[0-9a-f]{64}$/),
  fileCount: z.number().int().nonnegative(),
  /** Size of the extracted files. */
  sizeBytes: z.number().int().nonnegative(),
  createdAt: z.iso.datetime(),
});
export type Source = z.infer<typeof SourceSchema>;

/** Body of the `201` answer to `POST /v1/sources`. */
export const SourceUploadedSchema = z.object({ source: SourceSchema });
export type SourceUploaded = z.infer<typeof SourceUploadedSchema>;
