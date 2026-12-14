import { z } from "zod";
import {
  MAX_PART_URLS_PER_REQUEST,
  MAX_UPLOAD_BYTES,
  UPLOAD_CONTENT_TYPES,
} from "./upload.service.ts";

// V2 upload request bodies/params. The declared size and type are untrusted: the size is
// enforced again at complete (ListParts sums, HEAD), the type is probed by V3 (ffprobe).

export const startUploadBodySchema = z.strictObject({
  sizeBytes: z.number().int().min(1).max(MAX_UPLOAD_BYTES),
  contentType: z.enum(UPLOAD_CONTENT_TYPES),
});

export type StartUploadBody = z.infer<typeof startUploadBodySchema>;

export const partUrlsBodySchema = z.strictObject({
  partNumbers: z
    .array(z.number().int().min(1).max(10_000))
    .min(1)
    .max(MAX_PART_URLS_PER_REQUEST)
    .refine((numbers) => new Set(numbers).size === numbers.length, "partNumbers must be unique"),
});

export type PartUrlsBody = z.infer<typeof partUrlsBodySchema>;

export const assetIdParamsSchema = z.object({
  assetId: z.guid("Invalid asset id"),
});

export type AssetIdParams = z.infer<typeof assetIdParamsSchema>;
