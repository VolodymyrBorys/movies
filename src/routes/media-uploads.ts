import { Router } from "express";
import { protect } from "../modules/auth/auth.middleware.ts";
import {
  abortUpload,
  completeUpload,
  createPartUrls,
  getUpload,
  startUpload,
} from "../modules/media/upload.controller.ts";
import {
  assetIdParamsSchema,
  partUrlsBodySchema,
  startUploadBodySchema,
} from "../modules/media/upload-validation.ts";
import { movieIdParamsSchema } from "../modules/movies/validation/movie-id-params.ts";
import { asyncHandler } from "../utils/errors.ts";
import { validate } from "../utils/validate-query.ts";

// V2 video uploads (V2-a: admin only). Auth (Origin + session + role) before validation, as on
// every protected route. The part bytes never reach this router: the browser PUTs them to
// `/movies-media/uploads/…` (object storage behind the same origin) with presigned URLs.
// No Idempotency-Key: start resumes the open upload of the same file, complete/abort are
// idempotent by state.

export const router = Router();

router.post(
  "/movies/:id/uploads",
  ...protect("admin"),
  validate("params", movieIdParamsSchema),
  validate("body", startUploadBodySchema),
  asyncHandler(startUpload),
);

router.get(
  "/media-uploads/:assetId",
  ...protect("admin"),
  validate("params", assetIdParamsSchema),
  asyncHandler(getUpload),
);

router.post(
  "/media-uploads/:assetId/part-urls",
  ...protect("admin"),
  validate("params", assetIdParamsSchema),
  validate("body", partUrlsBodySchema),
  asyncHandler(createPartUrls),
);

router.post(
  "/media-uploads/:assetId/complete",
  ...protect("admin"),
  validate("params", assetIdParamsSchema),
  asyncHandler(completeUpload),
);

router.delete(
  "/media-uploads/:assetId",
  ...protect("admin"),
  validate("params", assetIdParamsSchema),
  asyncHandler(abortUpload),
);
